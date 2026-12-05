import 'dart:convert';

/// Decodes an EPUB text document, honouring the UTF-16 BOM the spec allows.
///
/// Old books also ship a UTF-8 BOM, and some contain stray invalid bytes in
/// the OPF, nav or NCX. Replacement characters are always better than failing
/// to open the whole book.
///
/// EPUB requires UTF-8 or UTF-16, but older EPUB 2 files are often written in
/// ISO-8859-1 or Windows-1252 and say so in their XML declaration, `<meta>`
/// charset or CSS `@charset`. Decoded as UTF-8, every accented letter in them
/// became U+FFFD, so a declared legacy encoding is honoured when the bytes are
/// not valid UTF-8.
String decodeEpubText(List<int> bytes) {
  if (bytes.length >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE) {
    return _decodeUtf16(bytes.sublist(2), littleEndian: true);
  }
  if (bytes.length >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF) {
    return _decodeUtf16(bytes.sublist(2), littleEndian: false);
  }
  if (bytes.length >= 3 &&
      bytes[0] == 0xEF &&
      bytes[1] == 0xBB &&
      bytes[2] == 0xBF) {
    return utf8.decode(bytes.sublist(3), allowMalformed: true);
  }
  if (_declaresWindows1252(bytes)) {
    // A file labelled with a legacy encoding is sometimes really UTF-8. Valid
    // multi-byte UTF-8 almost never occurs by accident in Latin text, so a
    // clean UTF-8 decode wins over the label.
    try {
      return utf8.decode(bytes);
    } on FormatException {
      return _decodeWindows1252(bytes);
    }
  }
  return utf8.decode(bytes, allowMalformed: true);
}

/// Labels decoded as Windows-1252. Like browsers (WHATWG Encoding), ISO-8859-1
/// is treated as Windows-1252: real files labelled Latin-1 routinely contain
/// curly quotes and dashes in the 0x80–0x9F range, which Latin-1 maps to
/// invisible control characters.
const _windows1252Labels = {
  'iso-8859-1',
  'iso8859-1',
  'iso_8859-1',
  'iso-ir-100',
  'latin1',
  'latin-1',
  'l1',
  'cp819',
  'ibm819',
  'us-ascii',
  'ascii',
  'windows-1252',
  'cp1252',
  'x-cp1252',
};

/// The charset a document declares near its start, if any: an XML
/// declaration, a `<meta charset>` or `http-equiv` tag, or a CSS `@charset`.
String? _declaredCharset(List<int> bytes) {
  // Declarations are ASCII and appear before any content; a `<meta>` can
  // follow a long `<title>`, so look a little further than the XML prolog.
  final head = latin1.decode(bytes.take(1024).toList());
  final patterns = [
    RegExp(r'''^\s*<\?xml[^>]*?\bencoding\s*=\s*["']([^"']+)["']'''),
    RegExp(r'''^@charset\s+["']([^"']+)["']'''),
    RegExp(
      r'''<meta\b[^>]*?\bcharset\s*=\s*["']?([A-Za-z0-9._:-]+)''',
      caseSensitive: false,
    ),
  ];
  for (final pattern in patterns) {
    final match = pattern.firstMatch(head);
    if (match != null) return match.group(1)!.trim().toLowerCase();
  }
  return null;
}

bool _declaresWindows1252(List<int> bytes) {
  final charset = _declaredCharset(bytes);
  return charset != null && _windows1252Labels.contains(charset);
}

/// Windows-1252 code points for bytes 0x80–0x9F. The five unassigned bytes
/// map to the C1 control with the same value, as browsers do.
const _windows1252High = [
  0x20AC, 0x0081, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, //
  0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0x008D, 0x017D, 0x008F, //
  0x0090, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014, //
  0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x009D, 0x017E, 0x0178, //
];

String _decodeWindows1252(List<int> bytes) {
  final units = List<int>.filled(bytes.length, 0);
  for (var index = 0; index < bytes.length; index++) {
    final byte = bytes[index] & 0xFF;
    units[index] = byte >= 0x80 && byte < 0xA0
        ? _windows1252High[byte - 0x80]
        : byte;
  }
  return String.fromCharCodes(units);
}

String _decodeUtf16(List<int> bytes, {required bool littleEndian}) {
  final units = <int>[];
  for (var index = 0; index + 1 < bytes.length; index += 2) {
    units.add(
      littleEndian
          ? bytes[index] | (bytes[index + 1] << 8)
          : (bytes[index] << 8) | bytes[index + 1],
    );
  }
  return String.fromCharCodes(units);
}
