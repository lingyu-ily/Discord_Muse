import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import {
  LiveKitSignalingProxy,
  patchSignalRequestForStereoAudio,
} from '../src/audio/livekitStereoProxy.js';

function encodeVarint(value: number): Buffer {
  let v = value >>> 0;
  const bytes: number[] = [];
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function encodeVarintField(fieldNumber: number, value: number): Buffer {
  return Buffer.concat([encodeVarint((fieldNumber << 3) | 0), encodeVarint(value)]);
}

function encodeBytesField(fieldNumber: number, payload: Buffer): Buffer {
  return Buffer.concat([
    encodeVarint((fieldNumber << 3) | 2),
    encodeVarint(payload.length),
    payload,
  ]);
}

function encodeStringField(fieldNumber: number, value: string): Buffer {
  return encodeBytesField(fieldNumber, Buffer.from(value, 'utf8'));
}

function readVarint(buf: Buffer, offset: number): { value: number; next: number } {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length) {
    const b = buf[pos++];
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: result >>> 0, next: pos };
    shift += 7;
  }
  throw new Error('Truncated varint');
}

interface DecodedAddTrack {
  cid?: string;
  name?: string;
  type: number;
  disableDtx: boolean;
  source?: number;
  stereo: boolean;
  disableRed: boolean;
  audioFeatures: number[];
}

function decodeSignalRequestAddTrack(buf: Buffer): DecodedAddTrack | null {
  let pos = 0;
  let addTrackBuf: Buffer | null = null;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    pos = tag.next;
    const fieldNumber = tag.value >>> 3;
    const wireType = tag.value & 7;
    if (wireType === 0) {
      pos = readVarint(buf, pos).next;
    } else if (wireType === 2) {
      const len = readVarint(buf, pos);
      pos = len.next;
      const slice = buf.subarray(pos, pos + len.value);
      pos += len.value;
      if (fieldNumber === 4) addTrackBuf = slice;
    } else if (wireType === 1) {
      pos += 8;
    } else if (wireType === 5) {
      pos += 4;
    } else {
      throw new Error(`Unexpected wireType ${wireType}`);
    }
  }
  if (!addTrackBuf) return null;

  const decoded: DecodedAddTrack = {
    type: 0,
    disableDtx: false,
    stereo: false,
    disableRed: false,
    audioFeatures: [],
  };
  let p = 0;
  while (p < addTrackBuf.length) {
    const tag = readVarint(addTrackBuf, p);
    p = tag.next;
    const fieldNumber = tag.value >>> 3;
    const wireType = tag.value & 7;
    if (wireType === 0) {
      const val = readVarint(addTrackBuf, p);
      p = val.next;
      if (fieldNumber === 3) decoded.type = val.value;
      else if (fieldNumber === 7) decoded.disableDtx = val.value !== 0;
      else if (fieldNumber === 8) decoded.source = val.value;
      else if (fieldNumber === 12) decoded.stereo = val.value !== 0;
      else if (fieldNumber === 13) decoded.disableRed = val.value !== 0;
      else if (fieldNumber === 17) decoded.audioFeatures.push(val.value);
    } else if (wireType === 2) {
      const len = readVarint(addTrackBuf, p);
      p = len.next;
      const slice = addTrackBuf.subarray(p, p + len.value);
      p += len.value;
      if (fieldNumber === 1) decoded.cid = slice.toString('utf8');
      else if (fieldNumber === 2) decoded.name = slice.toString('utf8');
      else if (fieldNumber === 17) {
        let fp = 0;
        while (fp < slice.length) {
          const item = readVarint(slice, fp);
          decoded.audioFeatures.push(item.value);
          fp = item.next;
        }
      }
    } else if (wireType === 1) {
      p += 8;
    } else if (wireType === 5) {
      p += 4;
    }
  }
  return decoded;
}

test('patchSignalRequestForStereoAudio injects stereo=true, TF_STEREO, and TF_NO_DTX on audio AddTrackRequest', () => {
  const addTrack = Buffer.concat([
    encodeStringField(1, 'cid-audio-1'),
    encodeStringField(2, 'audio'),
    // type = 0 (AUDIO) omitted as proto3 default
    encodeVarintField(7, 1), // disable_dtx = true
    encodeVarintField(8, 2), // source = MICROPHONE
    encodeVarintField(13, 1), // disable_red = true
  ]);
  const signalReq = encodeBytesField(4, addTrack);

  const res = patchSignalRequestForStereoAudio(signalReq);
  assert.equal(res.patched, true);

  const decoded = decodeSignalRequestAddTrack(res.buffer);
  assert.ok(decoded);
  assert.equal(decoded.cid, 'cid-audio-1');
  assert.equal(decoded.name, 'audio');
  assert.equal(decoded.type, 0);
  assert.equal(decoded.disableDtx, true);
  assert.equal(decoded.disableRed, true);
  assert.equal(decoded.source, 2);
  assert.equal(decoded.stereo, true);
  assert.deepEqual(decoded.audioFeatures, [0, 1]);
});

test('patchSignalRequestForStereoAudio preserves existing audio_features and avoids duplicates', () => {
  const addTrack = Buffer.concat([
    encodeStringField(1, 'cid-audio-2'),
    encodeStringField(2, 'audio'),
    encodeBytesField(17, Buffer.from([6])), // TF_PRECONNECT_BUFFER
  ]);
  const signalReq = encodeBytesField(4, addTrack);

  const res = patchSignalRequestForStereoAudio(signalReq);
  assert.equal(res.patched, true);

  const decoded = decodeSignalRequestAddTrack(res.buffer);
  assert.ok(decoded);
  assert.equal(decoded.stereo, true);
  assert.deepEqual(decoded.audioFeatures, [6, 0]);

  // Running again on the already-patched frame should be a no-op
  const res2 = patchSignalRequestForStereoAudio(res.buffer);
  assert.equal(res2.patched, false);
  assert.deepEqual(res2.buffer, res.buffer);
});

test('patchSignalRequestForStereoAudio leaves video tracks, non-add_track signals, and malformed buffers untouched', () => {
  const videoAddTrack = Buffer.concat([
    encodeStringField(1, 'cid-video-1'),
    encodeStringField(2, 'video'),
    encodeVarintField(3, 1), // TrackType.VIDEO
    encodeVarintField(8, 1), // source = CAMERA
  ]);
  const videoSignal = encodeBytesField(4, videoAddTrack);
  const videoRes = patchSignalRequestForStereoAudio(videoSignal);
  assert.equal(videoRes.patched, false);
  assert.deepEqual(videoRes.buffer, videoSignal);

  const pingSignal = encodeVarintField(14, 123456);
  const pingRes = patchSignalRequestForStereoAudio(pingSignal);
  assert.equal(pingRes.patched, false);
  assert.deepEqual(pingRes.buffer, pingSignal);

  const truncated = Buffer.from([0x22, 0x7f, 0x01, 0x02]);
  const badRes = patchSignalRequestForStereoAudio(truncated);
  assert.equal(badRes.patched, false);
  assert.deepEqual(badRes.buffer, truncated);

  const emptyRes = patchSignalRequestForStereoAudio(Buffer.alloc(0));
  assert.equal(emptyRes.patched, false);
});

test('LiveKitSignalingProxy forwards HTTP requests and patches binary audio AddTrackRequest over WebSocket', async (t) => {
  const receivedBinary: Buffer[] = [];
  const receivedPaths: string[] = [];

  const upstreamWss = new WebSocketServer({ noServer: true });
  const upstreamServer = http.createServer((req, res) => {
    receivedPaths.push(`HTTP:${req.url}`);
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok-validate');
  });

  upstreamServer.on('upgrade', (req, socket, head) => {
    receivedPaths.push(`WS:${req.url}`);
    upstreamWss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          receivedBinary.push(buf);
          // Echo a mock SignalResponse back to the client
          ws.send(Buffer.from('server-ack'), { binary: true });
        }
      });
    });
  });

  await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
  const upstreamPort = (upstreamServer.address() as AddressInfo).port;

  let patchCount = 0;
  const proxy = new LiveKitSignalingProxy(`ws://127.0.0.1:${upstreamPort}`, {
    onPatchedAudioTrack: () => {
      patchCount++;
    },
  });
  const localUrl = await proxy.start();

  t.after(async () => {
    await proxy.close();
    await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
    await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
  });

  // 1. Verify HTTP proxy (/rtc/validate)
  const httpUrl = localUrl.replace(/^ws:/, 'http:') + '/rtc/validate?access_token=abc';
  const httpResp = await fetch(httpUrl);
  assert.equal(httpResp.status, 200);
  assert.equal(await httpResp.text(), 'ok-validate');

  // 2. Verify WebSocket signaling proxy & stereo patching
  const audioAddTrack = encodeBytesField(
    4,
    Buffer.concat([
      encodeStringField(1, 'cid-e2e'),
      encodeStringField(2, 'audio'),
      encodeVarintField(7, 1),
      encodeVarintField(13, 1),
    ]),
  );
  const pingReq = encodeVarintField(14, 999);

  const clientReplies: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    const clientWs = new WebSocket(`${localUrl}/rtc?access_token=abc&protocol=15`);
    clientWs.on('open', () => {
      clientWs.send(audioAddTrack, { binary: true });
      clientWs.send(pingReq, { binary: true });
    });
    clientWs.on('message', (data) => {
      clientReplies.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
      if (clientReplies.length >= 2) {
        clientWs.close();
        resolve();
      }
    });
    clientWs.on('error', reject);
  });

  assert.equal(patchCount, 1);
  assert.equal(receivedBinary.length, 2);
  const decoded = decodeSignalRequestAddTrack(receivedBinary[0]);
  assert.ok(decoded);
  assert.equal(decoded.cid, 'cid-e2e');
  assert.equal(decoded.stereo, true);
  assert.deepEqual(decoded.audioFeatures, [0, 1]);
  assert.deepEqual(receivedBinary[1], pingReq);
  assert.equal(clientReplies[0].toString('utf8'), 'server-ack');
  assert.ok(receivedPaths.some((p) => p.startsWith('HTTP:/rtc/validate')));
  assert.ok(receivedPaths.some((p) => p.startsWith('WS:/rtc?access_token=abc')));
});
