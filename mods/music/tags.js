// Music tag readers (ID3v1/v2, MP4 atoms, jsmediatags wrapper).
(function () {
'use strict';
// ID3 Tag Parser for MP3 files
const ID3Parser = {
  // Parse ID3v1 tags (last 128 bytes of MP3 file)
  parseID3v1: async function(file) {
    try {
      if (!file || !file.url || !file.name.toLowerCase().endsWith('.mp3')) {
        return null;
      }
      
      const response = await fetch(file.url);
      const arrayBuffer = await response.arrayBuffer();
      const uint8Array = new Uint8Array(arrayBuffer);
      
      // ID3v1 tag is the last 128 bytes
      if (uint8Array.length < 128) return null;
      
      const tagStart = uint8Array.length - 128;
      const tag = uint8Array.slice(tagStart, tagStart + 128);
      
      // Check for ID3v1 signature
      if (String.fromCharCode(tag[0], tag[1], tag[2]) !== 'TAG') {
        return null;
      }
      
      // Extract text fields (each is 30 bytes)
      const extractText = (start, length = 30) => {
        const bytes = tag.slice(start, start + length);
        // Find null terminator
        let end = length;
        for (let i = 0; i < length; i++) {
          if (bytes[i] === 0) {
            end = i;
            break;
          }
        }
        return String.fromCharCode.apply(null, bytes.slice(0, end)).trim();
      };
      
      return {
        title: extractText(3),
        artist: extractText(33),
        album: extractText(63),
        year: extractText(93, 4),
        comment: extractText(97, 30),
        genre: tag[127] // Genre byte
      };
    } catch (error) {
      console.error('Error parsing ID3v1:', error);
      return null;
    }
  },
  
  // Parse ID3v2 tags (more complex, at the beginning of the file)
  parseID3v2: async function(file) {
    try {
      if (!file || !file.url || !file.name.toLowerCase().endsWith('.mp3')) {
        return null;
      }
      
      const response = await fetch(file.url);
      const arrayBuffer = await response.arrayBuffer();
      const uint8Array = new Uint8Array(arrayBuffer);
      
      // Check for ID3v2 signature (first 3 bytes should be 'ID3')
      if (uint8Array.length < 10 || 
          String.fromCharCode(uint8Array[0], uint8Array[1], uint8Array[2]) !== 'ID3') {
        return null;
      }
      
      // Get version (byte 3 is major version, byte 4 is minor version)
      const majorVersion = uint8Array[3];
      const minorVersion = uint8Array[4];
      
      // Byte 5: flags
      // Bytes 6-9: size (synchsafe integer)
      const headerFlags = uint8Array[5];
      const size = this.parseSynchsafeInteger(uint8Array.slice(6, 10));

      // ID3v2.2 uses 3-character frame IDs with a 6-byte frame header
      // (3-byte ID + 3-byte plain size, no flags, no synchsafe encoding).
      // ID3v2.3/2.4 use 4-character IDs with a 10-byte header (synchsafe
      // size in v2.4, plain-but-still-4-byte size in v2.3).
      const isV22 = majorVersion === 2;
      const frameIdLen = isV22 ? 3 : 4;
      const frameHeaderLen = isV22 ? 6 : 10;

      // Whole-tag unsynchronisation (byte 5, bit 0x80): every inserted
      // 0xFF 0x00 pair must be stripped before frames are read, or frame
      // boundaries and text will be corrupted.
      let tagBody = uint8Array.slice(10, 10 + size);
      if (headerFlags & 0x80) {
        tagBody = this.removeUnsynchronisation(tagBody);
      }

      // Parse extended header if present (v2.3/2.4 only; not used in v2.2)
      let offset = 0;
      if (!isV22 && (headerFlags & 0x40)) {
        // Extended header size (4 bytes synchsafe)
        const extHeaderSize = this.parseSynchsafeInteger(tagBody.slice(offset, offset + 4));
        offset += 4 + extHeaderSize;
      }
      
      // Parse frames
      const tags = {};
      const endOffset = tagBody.length;
      
      while (offset + frameHeaderLen <= endOffset) {
        // Frame ID (3 or 4 bytes depending on version)
        let frameId = '';
        for (let i = 0; i < frameIdLen; i++) frameId += String.fromCharCode(tagBody[offset + i]);

        // Padding reached (null byte where an ID should start)
        if (tagBody[offset] === 0) break;

        let frameSize;
        if (isV22) {
          // 3-byte plain (not synchsafe) integer
          frameSize = (tagBody[offset + 3] << 16) | (tagBody[offset + 4] << 8) | tagBody[offset + 5];
        } else if (majorVersion === 4) {
          frameSize = this.parseSynchsafeInteger(tagBody.slice(offset + 4, offset + 8));
        } else {
          // v2.3 frame sizes are a plain 4-byte big-endian integer, not synchsafe
          frameSize = (tagBody[offset + 4] << 24) | (tagBody[offset + 5] << 16) | (tagBody[offset + 6] << 8) | tagBody[offset + 7];
        }
        
        offset += frameHeaderLen;
        
        // Skip frame if we don't have enough data
        if (offset + frameSize > tagBody.length || frameSize < 0) break;
        
        // Parse frame content
        const frameData = tagBody.slice(offset, offset + frameSize);
        
        // Map v2.2's 3-char IDs to the v2.3/2.4 equivalents so downstream
        // naming logic doesn't need to know which version it's reading.
        const v22ToV23 = {
          'TT2': 'TIT2', 'TP1': 'TPE1', 'TAL': 'TALB', 'TYE': 'TYER',
          'TCO': 'TCON', 'TCM': 'TCOM', 'TRK': 'TRCK', 'PIC': 'APIC',
        };
        const canonicalId = isV22 ? (v22ToV23[frameId] || frameId) : frameId;

        // Handle text frames
        if (canonicalId.startsWith('T')) {
          const text = this.parseTextFrame(frameData, majorVersion);
          if (text) {
            // Map common frame IDs to friendly names
            const frameNames = {
              'TIT2': 'title',
              'TPE1': 'artist',
              'TALB': 'album',
              'TYER': 'year',
              'TCON': 'genre',
              'TCOM': 'composer',
              'TRCK': 'trackNumber'
            };
            const key = frameNames[canonicalId] || canonicalId.toLowerCase();
            tags[key] = text;
          }
        }
        // Handle picture frames (APIC in v2.3/2.4, PIC in v2.2)
        else if (canonicalId === 'APIC') {
          const artwork = this.parseAPICFrame(frameData, isV22);
          if (artwork) tags.artwork = artwork;
        }
        
        offset += frameSize;
      }
      
      return tags;
    } catch (error) {
      console.error('Error parsing ID3v2:', error);
      return null;
    }
  },
  
  // APIC frame layout: [encoding:1][MIME type, null-terminated][picture type:1]
  // [description, null-terminated in `encoding`][raw image bytes: rest of frame]
  parseAPICFrame: function(frameData, isV22 = false) {
    try {
      if (!frameData || frameData.length < 4) return null;
      const encoding = frameData[0];
      let offset = 1;

      let mimeType;
      if (isV22) {
        // PIC frame: 3-char image format code ('JPG'/'PNG'/etc), not
        // null-terminated, no free-text MIME string.
        const format = String.fromCharCode(frameData[1], frameData[2], frameData[3]).toUpperCase();
        mimeType = format === 'PNG' ? 'image/png' : format === 'JPG' ? 'image/jpeg' : format === 'LINK' ? null : `image/${format.toLowerCase()}`;
        offset = 4;
      } else {
        let mimeEnd = offset;
        while (mimeEnd < frameData.length && frameData[mimeEnd] !== 0) mimeEnd++;
        mimeType = String.fromCharCode.apply(null, frameData.slice(offset, mimeEnd)) || 'image/jpeg';
        if (mimeType === '-->') mimeType = null; // link to external image, not embedded data — skip
        offset = mimeEnd + 1;
      }
      
      const pictureType = frameData[offset];
      offset += 1;
      
      // Description terminator is 2 null bytes for UTF-16 encodings (1, 2), 1 for others
      const isDoubleByte = encoding === 1 || encoding === 2;
      let descEnd = offset;
      if (isDoubleByte) {
        while (descEnd < frameData.length - 1 && !(frameData[descEnd] === 0 && frameData[descEnd + 1] === 0)) descEnd += 2;
        offset = descEnd + 2;
      } else {
        while (descEnd < frameData.length && frameData[descEnd] !== 0) descEnd++;
        offset = descEnd + 1;
      }
      
      if (!mimeType || offset >= frameData.length) return null;
      
      return {
        mimeType,
        pictureType,
        data: frameData.slice(offset),
      };
    } catch (error) {
      console.error('Error parsing APIC frame:', error);
      return null;
    }
  },
  
  // Parse synchsafe integer (used in ID3v2)
  parseSynchsafeInteger: function(bytes) {
    let result = 0;
    for (let i = 0; i < bytes.length; i++) {
      result = (result << 7) | (bytes[i] & 0x7f);
    }
    return result;
  },

  // Strip ID3v2 unsynchronisation: every 0xFF 0x00 pair inserted by the
  // encoder to avoid false MPEG sync signals must be collapsed back to 0xFF.
  removeUnsynchronisation: function(bytes) {
    const out = new Uint8Array(bytes.length);
    let j = 0;
    for (let i = 0; i < bytes.length; i++) {
      out[j++] = bytes[i];
      if (bytes[i] === 0xff && bytes[i + 1] === 0x00) i++;
    }
    return out.slice(0, j);
  },
  
  // Parse text frame content
  parseTextFrame: function(data, version) {
    if (data.length === 0) return null;
    
    // First byte is text encoding
    const encoding = data[0];
    const textData = data.slice(1);
    
    // Find null terminator(s). UTF-16 encodings (1, 2) use a 2-byte
    // terminator (0x00 0x00) since 0x00 alone is a valid half of a
    // UTF-16 code unit for any ASCII-range character — scanning for a
    // single 0x00 there truncates the text after its first character.
    const isDoubleByte = encoding === 1 || encoding === 2;
    let end = textData.length;
    if (isDoubleByte) {
      for (let i = 0; i + 1 < textData.length; i += 2) {
        if (textData[i] === 0 && textData[i + 1] === 0) {
          end = i;
          break;
        }
      }
    } else {
      for (let i = 0; i < textData.length; i++) {
        if (textData[i] === 0) {
          end = i;
          break;
        }
      }
    }
    
    const textBytes = textData.slice(0, end);
    
    // Handle different encodings
    switch (encoding) {
      case 0: // ISO-8859-1
        return String.fromCharCode.apply(null, textBytes);
      case 1: // UTF-16 with BOM
        return this.decodeUTF16(textBytes);
      case 2: // UTF-16BE
        return this.decodeUTF16BE(textBytes);
      case 3: // UTF-8
        return new TextDecoder('utf-8').decode(textBytes);
      default:
        return String.fromCharCode.apply(null, textBytes);
    }
  },
  
  // Decode UTF-16 text
  decodeUTF16: function(bytes) {
    try {
      // Check for BOM
      if (bytes.length >= 2) {
        if (bytes[0] === 0xFF && bytes[1] === 0xFE) {
          // UTF-16 LE
          return new TextDecoder('utf-16le').decode(bytes.slice(2));
        } else if (bytes[0] === 0xFE && bytes[1] === 0xFF) {
          // UTF-16 BE
          return new TextDecoder('utf-16be').decode(bytes.slice(2));
        }
      }
      // Try both
      try {
        return new TextDecoder('utf-16le').decode(bytes);
      } catch (e) {
        return new TextDecoder('utf-16be').decode(bytes);
      }
    } catch (error) {
      return String.fromCharCode.apply(null, bytes);
    }
  },
  
  // Decode UTF-16BE text
  decodeUTF16BE: function(bytes) {
    try {
      return new TextDecoder('utf-16be').decode(bytes);
    } catch (error) {
      return String.fromCharCode.apply(null, bytes);
    }
  },
  
  // Parse any available ID3 tags from a file
  parseTags: async function(file) {
    if (!file || !file.url || !file.name.toLowerCase().endsWith('.mp3')) {
      return {};
    }
    
    try {
      // Try ID3v2 first (more common)
      let tags = await this.parseID3v2(file);
      if (tags && Object.keys(tags).length > 0) {
        return tags;
      }
      
      // Fall back to ID3v1
      tags = await this.parseID3v1(file);
      return tags || {};
    } catch (error) {
      console.error('Error parsing ID3 tags:', error);
      return {};
    }
  }
};

function parseMp3TagsWithJsMediaTags(file) {
  if (!window.jsmediatags) return Promise.resolve(null);
  const source = file.sourceFile || file.mediaBlob || file.url;
  if (!source) return Promise.resolve(null);

  return new Promise((resolve) => {
    window.jsmediatags.read(source, {
      onSuccess: ({ tags }) => {
        const artwork = tags.picture;
        resolve({
          title: tags.title,
          artist: tags.artist,
          album: tags.album,
          year: tags.year,
          genre: tags.genre,
          trackNumber: tags.track,
          artwork: artwork ? {
            mimeType: artwork.format,
            pictureType: artwork.type,
            data: new Uint8Array(artwork.data),
          } : null,
        });
      },
      onError: () => resolve(null),
    });
  });
}

// Tag parser for MP4/MOV/M4A containers — reads the iTunes-style metadata
// atoms nested at moov > udta > meta > ilst. Each box is [4-byte size][4-byte
// type][payload]; 'meta' is the one oddball with a 4-byte version/flags
// header before its own children.
const MP4TagParser = {
  FIELD_MAP: {
    '\u00a9nam': 'title',
    '\u00a9ART': 'artist',
    '\u00a9alb': 'album',
    '\u00a9day': 'year',
    '\u00a9gen': 'genre',
    '\u00a9wrt': 'composer',
    'trkn': 'trackNumber',
  },

  readBoxes: function(view, start, end) {
    const boxes = [];
    let offset = start;
    while (offset + 8 <= end) {
      const size = view.getUint32(offset);
      if (size < 8) break; // malformed, or a 0/1-sized box we don't need to handle here
      const type = String.fromCharCode(
        view.getUint8(offset + 4), view.getUint8(offset + 5),
        view.getUint8(offset + 6), view.getUint8(offset + 7)
      );
      boxes.push({ type, contentStart: offset + 8, contentEnd: Math.min(offset + size, end) });
      offset += size;
    }
    return boxes;
  },

  parseTags: async function(file) {
    if (!file || !file.url) return {};

    try {
      const response = await fetch(file.url);
      const buffer = await response.arrayBuffer();
      const view = new DataView(buffer);

      const moov = this.readBoxes(view, 0, buffer.byteLength).find((b) => b.type === 'moov');
      if (!moov) return {};

      const udta = this.readBoxes(view, moov.contentStart, moov.contentEnd).find((b) => b.type === 'udta');
      if (!udta) return {};

      const meta = this.readBoxes(view, udta.contentStart, udta.contentEnd).find((b) => b.type === 'meta');
      if (!meta) return {};

      // 'meta' has a 4-byte version/flags field before its children — skip it
      const ilst = this.readBoxes(view, meta.contentStart + 4, meta.contentEnd).find((b) => b.type === 'ilst');
      if (!ilst) return {};

      const tags = {};
      for (const item of this.readBoxes(view, ilst.contentStart, ilst.contentEnd)) {
        const fieldName = this.FIELD_MAP[item.type];
        if (!fieldName) continue;

        const dataBox = this.readBoxes(view, item.contentStart, item.contentEnd).find((b) => b.type === 'data');
        if (!dataBox) continue;

        // data box: 4-byte type indicator, 4-byte locale, then the payload
        const payloadStart = dataBox.contentStart + 8;
        if (payloadStart >= dataBox.contentEnd) continue;
        const payloadBytes = new Uint8Array(buffer, payloadStart, dataBox.contentEnd - payloadStart);

        if (fieldName === 'trackNumber' && payloadBytes.length >= 4) {
          tags[fieldName] = String(payloadBytes[3]); // trkn payload is binary; track # sits at byte 3
        } else {
          tags[fieldName] = new TextDecoder('utf-8').decode(payloadBytes);
        }
      }

      return tags;
    } catch (error) {
      console.error('Error parsing MP4 tags:', error);
      return {};
    }
  },
};

// Best tags available for a file: jsmediatags first for MP3, then the
// hand-written parsers. `file` needs { name, url }.
async function readTags(file) {
  const lower = String(file.name || '').toLowerCase();
  try {
    if (lower.endsWith('.mp3')) {
      return (await parseMp3TagsWithJsMediaTags(file)) || (await ID3Parser.parseTags(file)) || {};
    }
    if (lower.endsWith('.mp4') || lower.endsWith('.m4a') || lower.endsWith('.mov')) {
      return (await MP4TagParser.parseTags(file)) || {};
    }
  } catch (error) {
    console.warn('[music] tag read failed:', file.name, error);
  }
  return {};
}

window.ModAPI.musicMod = Object.assign(window.ModAPI.musicMod || {}, { readTags });
})();
