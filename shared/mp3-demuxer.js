/* MIT. Reusable streaming MP3 demuxer with Xing/LAME gapless trim and ID3v1/v2 handling. */
(() => {
  'use strict';

  const BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
  const BITRATES_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
  const RATES_V1 = [44100, 48000, 32000];
  const RATES_V2 = [22050, 24000, 16000];
  const RATES_V25 = [11025, 12000, 8000];

  function concat(a, b) {
    if (a.byteLength === 0) return b;
    if (b.byteLength === 0) return a;
    const out = new Uint8Array(a.byteLength + b.byteLength);
    out.set(a, 0);
    out.set(b, a.byteLength);
    return out;
  }

  function parseMp3FrameHeader(buf, offset) {
    if (offset + 4 > buf.byteLength) return null;
    const b0 = buf[offset];
    const b1 = buf[offset + 1];
    const b2 = buf[offset + 2];
    const b3 = buf[offset + 3];

    if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return null;
    const versionBits = (b1 >> 3) & 0x03;
    const layerBits = (b1 >> 1) & 0x03;
    const bitrateIdx = (b2 >> 4) & 0x0f;
    const rateIdx = (b2 >> 2) & 0x03;
    const padding = (b2 >> 1) & 0x01;
    const channelMode = (b3 >> 6) & 0x03;

    if (versionBits === 1 || layerBits !== 1) return null;
    if (bitrateIdx === 0 || bitrateIdx === 15 || rateIdx === 3) return null;

    let version;
    let sampleRate;
    let samplesPerFrame;
    let bitrateKbps;

    if (versionBits === 3) {
      version = 1;
      sampleRate = RATES_V1[rateIdx];
      samplesPerFrame = 1152;
      bitrateKbps = BITRATES_V1_L3[bitrateIdx];
    } else if (versionBits === 2) {
      version = 2;
      sampleRate = RATES_V2[rateIdx];
      samplesPerFrame = 576;
      bitrateKbps = BITRATES_V2_L3[bitrateIdx];
    } else {
      version = 2.5;
      sampleRate = RATES_V25[rateIdx];
      samplesPerFrame = 576;
      bitrateKbps = BITRATES_V2_L3[bitrateIdx];
    }

    const channels = channelMode === 3 ? 1 : 2;
    const coeff = version === 1 ? 144000 : 72000;
    const frameLength = Math.floor((coeff * bitrateKbps) / sampleRate) + padding;
    if (frameLength < 24) return null;

    return { version, sampleRate, channels, bitrateKbps, samplesPerFrame, frameLength };
  }

  function parseXingOrVbri(frame, header) {
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const sideInfo =
      header.version === 1 ? (header.channels === 1 ? 17 : 32) : header.channels === 1 ? 9 : 17;
    const xingOff = 4 + sideInfo;

    if (xingOff + 8 <= frame.byteLength) {
      const tag = String.fromCharCode(
        frame[xingOff],
        frame[xingOff + 1],
        frame[xingOff + 2],
        frame[xingOff + 3],
      );
      if (tag === 'Xing' || tag === 'Info') {
        const flags = view.getUint32(xingOff + 4, false);
        let cursor = xingOff + 8;
        let frames;
        let bytes;
        let toc;
        if (flags & 0x01 && cursor + 4 <= frame.byteLength) {
          frames = view.getUint32(cursor, false);
          cursor += 4;
        }
        if (flags & 0x02 && cursor + 4 <= frame.byteLength) {
          bytes = view.getUint32(cursor, false);
          cursor += 4;
        }
        if (flags & 0x04 && cursor + 100 <= frame.byteLength) {
          toc = frame.slice(cursor, cursor + 100);
          cursor += 100;
        }
        if (flags & 0x08 && cursor + 4 <= frame.byteLength) {
          cursor += 4;
        }

        let encoderDelay = 0;
        let encoderPadding = 0;
        if (cursor + 24 <= frame.byteLength) {
          const encoderPrefix = String.fromCharCode(
            frame[cursor],
            frame[cursor + 1],
            frame[cursor + 2],
            frame[cursor + 3],
          );
          if (
            encoderPrefix === 'LAME' ||
            encoderPrefix === 'Lavc' ||
            encoderPrefix === 'Lavf' ||
            encoderPrefix === 'GOGO'
          ) {
            const d0 = frame[cursor + 21];
            const d1 = frame[cursor + 22];
            const d2 = frame[cursor + 23];
            const delay = (d0 << 4) | (d1 >> 4);
            const pad = ((d1 & 0x0f) << 8) | d2;
            if (delay <= 4096 && pad <= 4096) {
              encoderDelay = delay;
              encoderPadding = pad;
            }
          }
        }
        return { tag, frames, bytes, toc, encoderDelay, encoderPadding };
      }
    }

    const vbriOff = 36;
    if (vbriOff + 26 <= frame.byteLength) {
      const tag = String.fromCharCode(
        frame[vbriOff],
        frame[vbriOff + 1],
        frame[vbriOff + 2],
        frame[vbriOff + 3],
      );
      if (tag === 'VBRI') {
        const bytes = view.getUint32(vbriOff + 10, false);
        const frames = view.getUint32(vbriOff + 14, false);
        return { tag: 'VBRI', frames, bytes, encoderDelay: 0, encoderPadding: 0 };
      }
    }
    return null;
  }

  class Mp3Demuxer {
    constructor(contentLength) {
      this.contentLength = contentLength;
      this.format = null;
      this.buf = new Uint8Array(0);
      this.fileCursor = 0;
      this.id3Skip = 0;
      this.sampleCursor = 0;
      this.expectedSampleRate = 0;
      this.samplesPerFrame = 1152;
      this.toc = undefined;
      this.audioDataBytes = undefined;
      this.cbr = undefined;
      this.hasVbrTag = false;
      this.observedAudioBytes = 0;
      this.observedAudioFrames = 0;
      this.observedHighWaterByte = 0;
      this.observingSequential = true;
      this.resyncPending = false;
      this.seekFrame = undefined;
      this.skipFrames = 0;
      this.lastFrameEndOffset = -1;
      this.truncatedTail = false;
    }

    push(chunk) {
      if (!chunk || chunk.byteLength === 0) return [];
      this.buf = concat(this.buf, chunk);
      return this.extract(false);
    }

    flush() {
      const packets = this.extract(true);
      this.truncatedTail = false;
      if (this.buf.byteLength >= 4) {
        const tailHeader = parseMp3FrameHeader(this.buf, 0);
        if (tailHeader && tailHeader.frameLength > this.buf.byteLength) {
          this.truncatedTail = true;
        }
      } else if (
        this.format &&
        this.buf.byteLength > 0 &&
        this.fileCursor === this.lastFrameEndOffset
      ) {
        // At a known frame boundary (after valid MP3 frames), 1-3 trailing bytes that match
        // a valid MPEG Layer III frame header prefix indicate a truncated tail frame.
        const b0 = this.buf[0];
        const b1 = this.buf.byteLength >= 2 ? this.buf[1] : null;
        const b2 = this.buf.byteLength >= 3 ? this.buf[2] : null;
        const looksLikeSync =
          b0 === 0xff &&
          (b1 === null || ((b1 & 0xe0) === 0xe0 && ((b1 >> 3) & 0x03) !== 1 && ((b1 >> 1) & 0x03) === 1)) &&
          (b2 === null || (((b2 >> 4) & 0x0f) !== 0 && ((b2 >> 4) & 0x0f) !== 0x0f && ((b2 >> 2) & 0x03) !== 3));
        if (looksLikeSync) {
          this.truncatedTail = true;
        }
      }
      this.buf = new Uint8Array(0);
      return packets;
    }

    seekPlan(targetSeconds, contentLength) {
      const fmt = this.format;
      if (!fmt) return null;
      const totalLength = contentLength ?? this.contentLength;
      const clampedSec = Math.max(
        0,
        fmt.duration && (this.cbr || this.hasVbrTag)
          ? Math.min(targetSeconds, fmt.duration)
          : targetSeconds,
      );
      const targetSample = Math.round(clampedSec * fmt.sampleRate);
      if (targetSample === 0) {
        return { byteOffset: fmt.dataOffset, targetSample: 0, streamSample: -fmt.trimStart };
      }

      const reservoirSamples = Math.min(targetSample, this.samplesPerFrame * 2);
      const streamSample = targetSample - reservoirSamples;
      const warmupSec = streamSample / fmt.sampleRate;

      if (this.cbr) {
        const exactFrame = Math.floor((streamSample + fmt.trimStart) / this.samplesPerFrame);
        const frameStart = fmt.dataOffset + Math.floor(exactFrame * this.cbr.frameBytes);
        const byteOffset = Math.max(fmt.dataOffset, frameStart - 16);
        return {
          byteOffset,
          targetSample,
          streamSample: exactFrame * this.samplesPerFrame - fmt.trimStart,
        };
      }

      if (this.toc && fmt.duration && fmt.duration > 0) {
        const dataSize = this.audioDataBytes ?? (totalLength ? totalLength - fmt.dataOffset : 0);
        if (dataSize > 0) {
          const percent = Math.max(0, Math.min(99.999, (warmupSec / fmt.duration) * 100));
          const idx = Math.floor(percent);
          const fa = this.toc[idx];
          const fb = idx < 99 ? this.toc[idx + 1] : 256;
          const fx = fa + (fb - fa) * (percent - idx);
          const byteOffset = fmt.dataOffset + Math.floor((fx / 256) * dataSize);
          return {
            byteOffset,
            targetSample,
            streamSample: byteOffset === fmt.dataOffset ? -fmt.trimStart : streamSample,
          };
        }
      }

      if (fmt.byteRate && fmt.byteRate > 0) {
        const dataSize = this.audioDataBytes ?? (totalLength ? totalLength - fmt.dataOffset : 0);
        let byteOffset = fmt.dataOffset + Math.floor(warmupSec * fmt.byteRate);
        if (dataSize > 0) byteOffset = Math.min(byteOffset, fmt.dataOffset + dataSize);
        return {
          byteOffset,
          targetSample,
          streamSample: byteOffset === fmt.dataOffset ? -fmt.trimStart : streamSample,
        };
      }
      return null;
    }

    resetForSeek(target) {
      this.buf = new Uint8Array(0);
      this.id3Skip = 0;
      this.fileCursor = target.byteOffset;
      this.sampleCursor = target.streamSample + (this.format?.trimStart ?? 0);
      this.resyncPending = true;
      this.skipFrames = 0;
      this.lastFrameEndOffset = -1;
      this.seekFrame = this.cbr ? Math.round(this.sampleCursor / this.samplesPerFrame) : undefined;
      this.observingSequential = target.byteOffset === (this.format?.dataOffset ?? 0);
    }

    isTrailingId3v1(offset) {
      const tailLen = this.buf.byteLength - offset;
      return (
        tailLen >= 3 &&
        tailLen <= 128 &&
        this.buf[offset] === 0x54 &&
        this.buf[offset + 1] === 0x41 &&
        this.buf[offset + 2] === 0x47
      );
    }

    confirmSeekSync(header, eof) {
      if (!eof) {
        if (this.buf.byteLength < header.frameLength + 4) return 'wait';
        if (!this.isTrailingId3v1(header.frameLength)) {
          const next = parseMp3FrameHeader(this.buf, header.frameLength);
          if (!next || next.sampleRate !== header.sampleRate || next.channels !== header.channels) {
            return false;
          }
        }
      }
      this.resyncPending = false;
      const dataOffset = this.format?.dataOffset ?? 0;
      if (this.seekFrame !== undefined && this.cbr && header.bitrateKbps === this.cbr.bitrateKbps) {
        const found = Math.round((this.fileCursor - dataOffset) / this.cbr.frameBytes);
        this.skipFrames = Math.max(0, this.seekFrame - found);
      }
      this.seekFrame = undefined;
      return true;
    }

    consume(n) {
      this.buf = this.buf.subarray(n);
      this.fileCursor += n;
    }

    skipId3v2(eof) {
      while (true) {
        if (this.id3Skip > 0) {
          if (this.buf.byteLength < this.id3Skip) {
            this.id3Skip -= this.buf.byteLength;
            this.fileCursor += this.buf.byteLength;
            this.buf = new Uint8Array(0);
            return false;
          }
          this.consume(this.id3Skip);
          this.id3Skip = 0;
        }
        if (this.buf.byteLength === 0) return true;
        // Wait for the full 10-byte ID3v2 header when an incoming chunk splits "ID3..." mid-header.
        if (!eof && this.buf.byteLength < 10) {
          const partialId3 =
            (this.buf.byteLength === 1 && this.buf[0] === 0x49) ||
            (this.buf.byteLength === 2 && this.buf[0] === 0x49 && this.buf[1] === 0x44) ||
            (this.buf.byteLength >= 3 &&
              this.buf[0] === 0x49 &&
              this.buf[1] === 0x44 &&
              this.buf[2] === 0x33);
          if (partialId3) return false;
        }
        if (
          this.buf.byteLength >= 10 &&
          this.buf[0] === 0x49 &&
          this.buf[1] === 0x44 &&
          this.buf[2] === 0x33
        ) {
          const flags = this.buf[5];
          const size =
            ((this.buf[6] & 0x7f) << 21) |
            ((this.buf[7] & 0x7f) << 14) |
            ((this.buf[8] & 0x7f) << 7) |
            (this.buf[9] & 0x7f);
          const footer = flags & 0x10 ? 10 : 0;
          this.id3Skip = 10 + size + footer;
          continue;
        }
        return true;
      }
    }

    extract(eof) {
      const packets = [];
      while (true) {
        if (!this.skipId3v2(eof)) break;
        if (this.buf.byteLength < 4) break;

        if (
          this.buf[0] === 0x54 &&
          this.buf[1] === 0x41 &&
          this.buf[2] === 0x47 &&
          this.buf.byteLength <= 128
        ) {
          this.consume(this.buf.byteLength);
          break;
        }

        const header = parseMp3FrameHeader(this.buf, 0);
        if (!header) {
          let nextSync = -1;
          for (let i = 1; i < this.buf.byteLength - 1; i++) {
            if (this.buf[i] === 0xff && (this.buf[i + 1] & 0xe0) === 0xe0) {
              nextSync = i;
              break;
            }
          }
          if (nextSync === -1) {
            const keep = this.buf[this.buf.byteLength - 1] === 0xff ? 1 : 0;
            this.consume(this.buf.byteLength - keep);
            break;
          }
          this.consume(nextSync);
          continue;
        }

        if (this.expectedSampleRate && header.sampleRate !== this.expectedSampleRate) {
          this.consume(1);
          continue;
        }
        if (this.buf.byteLength < header.frameLength) break;

        if (!this.format && !eof) {
          if (this.buf.byteLength < header.frameLength + 4) break;
          const trailingId3v1 = this.isTrailingId3v1(header.frameLength);
          const nextHeader = trailingId3v1 ? null : parseMp3FrameHeader(this.buf, header.frameLength);
          if (!trailingId3v1 && (!nextHeader || nextHeader.sampleRate !== header.sampleRate)) {
            this.consume(1);
            continue;
          }
        }

        if (this.format && this.resyncPending) {
          const confirmed = this.confirmSeekSync(header, eof);
          if (confirmed === 'wait') break;
          if (!confirmed) {
            this.consume(1);
            continue;
          }
        }

        const frameBytes = this.buf.slice(0, header.frameLength);
        const frameOffset = this.fileCursor;
        this.consume(header.frameLength);
        this.lastFrameEndOffset = this.fileCursor;

        if (this.skipFrames > 0) {
          this.skipFrames--;
          continue;
        }

        if (!this.format) {
          this.expectedSampleRate = header.sampleRate;
          this.samplesPerFrame = header.samplesPerFrame;
          const xing = parseXingOrVbri(frameBytes, header);
          const dataOffset = xing ? this.fileCursor : frameOffset;
          const trimStart = xing?.encoderDelay ?? 0;
          const trimEnd = xing?.encoderPadding ?? 0;
          const rawBytes =
            xing?.bytes ??
            (this.contentLength && this.contentLength > dataOffset
              ? this.contentLength - dataOffset
              : undefined);
          this.audioDataBytes = rawBytes;
          this.observedHighWaterByte = dataOffset;
          this.observingSequential = true;
          this.toc = xing?.toc;
          this.hasVbrTag = Boolean(xing && xing.tag !== 'Info');
          if (!xing || xing.tag === 'Info') {
            this.cbr = {
              frameBytes:
                (header.samplesPerFrame / 8) * ((header.bitrateKbps * 1000) / header.sampleRate),
              bitrateKbps: header.bitrateKbps,
            };
          }

          let totalFrames;
          let duration;
          let byteRate = (header.bitrateKbps * 1000) / 8;

          if (xing?.frames && xing.frames > 0) {
            totalFrames = Math.max(0, xing.frames * header.samplesPerFrame - trimStart - trimEnd);
            duration = totalFrames / header.sampleRate;
            if (rawBytes && duration > 0) byteRate = rawBytes / duration;
          } else if (rawBytes && byteRate > 0) {
            duration = rawBytes / byteRate;
            totalFrames = Math.round(duration * header.sampleRate);
          }

          this.format = {
            codec: 'mp3',
            sampleRate: header.sampleRate,
            channels: header.channels,
            totalFrames,
            hasExactFrames: Boolean(xing?.frames && xing.frames > 0),
            duration,
            trimStart,
            trimEnd,
            dataOffset,
            dataSize: rawBytes,
            byteRate,
          };
          if (xing) continue;
        }

        let statsUpdated = false;
        if (this.observingSequential && frameOffset >= this.observedHighWaterByte) {
          this.observedAudioBytes += frameBytes.byteLength;
          this.observedAudioFrames++;
          this.observedHighWaterByte = frameOffset + frameBytes.byteLength;
          statsUpdated = true;
        }
        if (this.cbr && header.bitrateKbps !== this.cbr.bitrateKbps) {
          this.cbr = undefined;
          statsUpdated = true;
        }
        if (
          statsUpdated &&
          !this.cbr &&
          !this.hasVbrTag &&
          this.format &&
          this.observedAudioFrames > 0
        ) {
          const observedSec =
            (this.observedAudioFrames * header.samplesPerFrame) / header.sampleRate;
          if (observedSec > 0) {
            const byteRate = this.observedAudioBytes / observedSec;
            const duration =
              this.audioDataBytes && byteRate > 0
                ? this.audioDataBytes / byteRate
                : this.format.duration;
            this.format = { ...this.format, byteRate, duration };
          }
        }

        packets.push({
          data: frameBytes,
          timestampUs: Math.round((this.sampleCursor / header.sampleRate) * 1_000_000),
          durationUs: Math.round((header.samplesPerFrame / header.sampleRate) * 1_000_000),
          sampleOffset: this.sampleCursor,
          samples: this.samplesPerFrame,
        });
        this.sampleCursor += header.samplesPerFrame;
      }
      return packets;
    }
  }

  globalThis.GaplessMp3Demuxer = { Mp3Demuxer, parseMp3FrameHeader, parseXingOrVbri };
})();
