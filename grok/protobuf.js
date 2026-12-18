'use strict';
// Just enough protobuf for MRP (the Apple TV's media remote protocol, from pyatv's .proto files):
// a schema of { fieldNumber: [name, type, repeated?] } per message, decode to plain objects and
// encode back. Types: string, bytes, bool, int (varint, any int32/int64/uint/enum), double, float,
// or another schema's name (a nested message).

const S = {};
S.ProtocolMessage = {
  1: ['type', 'int'], 2: ['identifier', 'string'], 4: ['errorCode', 'int'], 5: ['timestamp', 'int'],
  78: ['errorDescription', 'string'], 85: ['uniqueIdentifier', 'string'],
  // extensions (one per message type)
  6: ['sendCommandMessage', 'SendCommandMessage'], 7: ['sendCommandResultMessage', 'SendCommandResultMessage'],
  9: ['setStateMessage', 'SetStateMessage'], 10: ['setArtworkMessage', 'SetArtworkMessage'],
  20: ['deviceInfoMessage', 'DeviceInfoMessage'], 21: ['clientUpdatesConfigMessage', 'ClientUpdatesConfigMessage'],
  29: ['getKeyboardSessionMessage', 'string'],
  37: ['playbackQueueRequestMessage', 'PlaybackQueueRequestMessage'],
  42: ['setConnectionStateMessage', 'SetConnectionStateMessage'],
  50: ['setNowPlayingClientMessage', 'SetNowPlayingClientMessage'],
  51: ['setNowPlayingPlayerMessage', 'SetNowPlayingPlayerMessage'],
  56: ['volumeDidChangeMessage', 'VolumeDidChangeMessage'],
  57: ['removeClientMessage', 'UpdateClientMessage'],
  58: ['removePlayerMessage', 'SetNowPlayingPlayerMessage'],
  59: ['updateClientMessage', 'UpdateClientMessage'],
  60: ['updateContentItemMessage', 'UpdateContentItemMessage'],
};
S.DeviceInfoMessage = {
  1: ['uniqueIdentifier', 'string'], 2: ['name', 'string'], 3: ['localizedModelName', 'string'],
  4: ['systemBuildVersion', 'string'], 5: ['applicationBundleIdentifier', 'string'],
  6: ['applicationBundleVersion', 'string'], 7: ['protocolVersion', 'int'], 8: ['lastSupportedMessageType', 'int'],
  9: ['supportsSystemPairing', 'bool'], 10: ['allowsPairing', 'bool'], 12: ['systemMediaApplication', 'string'],
  13: ['supportsACL', 'bool'], 14: ['supportsSharedQueue', 'bool'], 15: ['supportsExtendedMotion', 'bool'],
  17: ['sharedQueueVersion', 'int'], 19: ['deviceUID', 'string'], 21: ['deviceClass', 'int'],
  22: ['logicalDeviceCount', 'int'], 39: ['modelID', 'string'], 50: ['computerName', 'string'],
};
S.ClientUpdatesConfigMessage = { 1: ['artworkUpdates', 'bool'], 2: ['nowPlayingUpdates', 'bool'], 3: ['volumeUpdates', 'bool'],
  4: ['keyboardUpdates', 'bool'], 5: ['outputDeviceUpdates', 'bool'] };
S.SetConnectionStateMessage = { 1: ['state', 'int'] };
S.VolumeDidChangeMessage = { 1: ['volume', 'float'], 2: ['endpointUID', 'string'], 3: ['outputDeviceUID', 'string'] };
S.SetStateMessage = {
  1: ['nowPlayingInfo', 'NowPlayingInfo'], 3: ['playbackQueue', 'PlaybackQueue'], 4: ['displayID', 'string'],
  5: ['displayName', 'string'], 6: ['playbackState', 'int'], 9: ['playerPath', 'PlayerPath'],
  11: ['playbackStateTimestamp', 'double'],
};
S.NowPlayingInfo = {
  1: ['album', 'string'], 2: ['artist', 'string'], 3: ['duration', 'double'], 4: ['elapsedTime', 'double'],
  5: ['playbackRate', 'float'], 8: ['timestamp', 'double'], 9: ['title', 'string'], 17: ['isAlwaysLive', 'bool'],
  18: ['isAdvertisement', 'bool'],
};
S.PlaybackQueue = { 1: ['location', 'int'], 2: ['contentItems', 'ContentItem', true] };
S.ContentItem = { 1: ['identifier', 'string'], 2: ['metadata', 'ContentItemMetadata'], 3: ['artworkData', 'bytes'],
  13: ['artworkDataWidth', 'int'], 14: ['artworkDataHeight', 'int'] };
S.ContentItemMetadata = {
  1: ['title', 'string'], 2: ['subtitle', 'string'], 5: ['playbackProgress', 'float'], 6: ['albumName', 'string'],
  7: ['trackArtistName', 'string'], 8: ['albumArtistName', 'string'], 9: ['directorName', 'string'],
  10: ['seasonNumber', 'int'], 11: ['episodeNumber', 'int'], 12: ['releaseDate', 'double'], 14: ['duration', 'double'],
  15: ['localizedContentRating', 'string'], 19: ['artworkAvailable', 'bool'], 26: ['isStreamingContent', 'bool'],
  27: ['isCurrentlyPlaying', 'bool'], 31: ['artworkMIMEType', 'string'], 33: ['composer', 'string'],
  35: ['elapsedTime', 'double'], 36: ['genre', 'string'], 39: ['playbackRate', 'float'],
  44: ['contentIdentifier', 'string'], 59: ['defaultPlaybackRate', 'float'], 63: ['seriesName', 'string'],
  64: ['mediaType', 'int'], 65: ['mediaSubType', 'int'], 70: ['artworkURL', 'string'],
  74: ['elapsedTimeTimestamp', 'double'], 75: ['inferredTimestamp', 'double'], 76: ['serviceIdentifier', 'string'],
  80: ['artworkIdentifier', 'string'],
};
S.PlayerPath = { 1: ['origin', 'Origin'], 2: ['client', 'NowPlayingClient'], 3: ['player', 'NowPlayingPlayer'] };
S.Origin = { 1: ['type', 'int'], 2: ['displayName', 'string'], 3: ['identifier', 'int'] };
S.NowPlayingClient = { 1: ['processIdentifier', 'int'], 2: ['bundleIdentifier', 'string'],
  3: ['parentApplicationBundleIdentifier', 'string'], 7: ['displayName', 'string'] };
S.NowPlayingPlayer = { 1: ['identifier', 'string'], 2: ['displayName', 'string'], 3: ['isDefaultPlayer', 'bool'] };
S.SetNowPlayingClientMessage = { 1: ['client', 'NowPlayingClient'] };
S.SetNowPlayingPlayerMessage = { 1: ['playerPath', 'PlayerPath'] };
S.UpdateClientMessage = { 1: ['client', 'NowPlayingClient'] };
S.UpdateContentItemMessage = { 1: ['contentItems', 'ContentItem', true], 2: ['playerPath', 'PlayerPath'] };
S.SetArtworkMessage = { 1: ['jpegData', 'bytes'] };
S.PlaybackQueueRequestMessage = {
  1: ['location', 'int'], 2: ['length', 'int'], 3: ['includeMetadata', 'bool'], 4: ['artworkWidth', 'double'],
  5: ['artworkHeight', 'double'], 13: ['returnContentItemAssetsInUserCompletion', 'bool'], 14: ['playerPath', 'PlayerPath'],
};
S.SendCommandMessage = { 1: ['command', 'int'], 2: ['options', 'CommandOptions'], 3: ['playerPath', 'PlayerPath'] };
S.SendCommandResultMessage = { 1: ['playerPath', 'PlayerPath'], 2: ['sendError', 'int'], 3: ['statuses', 'SendCommandResultStatus', true] };
S.SendCommandResultStatus = { 1: ['statusCode', 'int'], 2: ['type', 'int'] };
S.CommandOptions = { 5: ['skipInterval', 'float'], 6: ['playbackRate', 'float'], 9: ['playbackPosition', 'double'],
  10: ['repeatMode', 'int'], 11: ['shuffleMode', 'int'] };

// ---- wire format ----

function readVarint(buf, p) {
  let v = 0n, shift = 0n;
  for (;;) {
    if (p >= buf.length) throw new Error('truncated varint');
    const b = buf[p++];
    v |= BigInt(b & 0x7f) << shift;
    if (!(b & 0x80)) break;
    shift += 7n;
  }
  return [v, p];
}
function writeVarint(v) {
  v = BigInt.asUintN(64, BigInt(v));
  const out = [];
  do { let b = Number(v & 0x7fn); v >>= 7n; if (v) b |= 0x80; out.push(b); } while (v);
  return Buffer.from(out);
}

function decode(schemaName, buf) {
  const schema = S[schemaName] || {};
  const out = {};
  let p = 0;
  while (p < buf.length) {
    let key; [key, p] = readVarint(buf, p);
    const field = Number(key >> 3n), wire = Number(key & 7n);
    let raw;
    if (wire === 0) [raw, p] = readVarint(buf, p);
    else if (wire === 1) { raw = buf.subarray(p, p + 8); p += 8; }
    else if (wire === 2) { let n; [n, p] = readVarint(buf, p); n = Number(n); raw = buf.subarray(p, p + n); p += n; }
    else if (wire === 5) { raw = buf.subarray(p, p + 4); p += 4; }
    else throw new Error('unsupported wire type ' + wire);
    const def = schema[field];
    if (!def) continue;                       // a field we don't use
    const [name, type, repeated] = def;
    let v;
    if (type === 'string') v = Buffer.from(raw).toString('utf8');
    else if (type === 'bytes') v = Buffer.from(raw);
    else if (type === 'bool') v = raw !== 0n;
    else if (type === 'int') { v = BigInt.asIntN(64, raw); v = v >= -(2n ** 53n) && v <= 2n ** 53n ? Number(v) : v; }
    else if (type === 'double') v = wire === 1 ? raw.readDoubleLE(0) : Number(raw);
    else if (type === 'float') v = wire === 5 ? raw.readFloatLE(0) : Number(raw);
    else v = decode(type, raw);
    if (repeated) (out[name] = out[name] || []).push(v);
    else out[name] = v;
  }
  return out;
}

function encode(schemaName, obj) {
  const schema = S[schemaName];
  const parts = [];
  for (const num of Object.keys(schema).map(Number).sort((a, b) => a - b)) {
    const [name, type, repeated] = schema[num];
    if (obj[name] === undefined || obj[name] === null) continue;
    for (const v of repeated ? obj[name] : [obj[name]]) {
      if (type === 'int' || type === 'bool') parts.push(writeVarint((num << 3) | 0), writeVarint(type === 'bool' ? (v ? 1 : 0) : v));
      else if (type === 'double') { const b = Buffer.alloc(8); b.writeDoubleLE(v); parts.push(writeVarint((num << 3) | 1), b); }
      else if (type === 'float') { const b = Buffer.alloc(4); b.writeFloatLE(v); parts.push(writeVarint((num << 3) | 5), b); }
      else {
        const b = type === 'string' ? Buffer.from(v, 'utf8') : type === 'bytes' ? v : encode(type, v);
        parts.push(writeVarint((num << 3) | 2), writeVarint(b.length), b);
      }
    }
  }
  return Buffer.concat(parts);
}

// Message type numbers (ProtocolMessage.Type) for the messages used here.
const T = { SEND_COMMAND: 1, SEND_COMMAND_RESULT: 2, SET_STATE: 4, SET_ARTWORK: 5, DEVICE_INFO: 15,
  CLIENT_UPDATES_CONFIG: 16, PLAYBACK_QUEUE_REQUEST: 32, DEVICE_INFO_UPDATE: 37, SET_CONNECTION_STATE: 38,
  SET_NOW_PLAYING_CLIENT: 46, SET_NOW_PLAYING_PLAYER: 47, VOLUME_DID_CHANGE: 52, REMOVE_CLIENT: 53,
  REMOVE_PLAYER: 54, UPDATE_CLIENT: 55, UPDATE_CONTENT_ITEM: 56, GET_KEYBOARD_SESSION: 24,
  SET_DEFAULT_SUPPORTED_COMMANDS: 72 };

module.exports = { decode, encode, readVarint, writeVarint, S, T };
