import protobuf, { type Reader } from 'protobufjs'
import { ExportRequestTally, MAX_ATTRIBUTES_PER_LIST } from './limits'

type DecodedMessage = Record<string, unknown>
type FieldReader = (reader: Reader, message: DecodedMessage) => void

const wireTypeBits = 3
const wireTypeMask = 7
const varint = 0
const fixed64 = 1
const lengthDelimited = 2

function tagOf(fieldNumber: number, wireType: number): number {
  return (fieldNumber << wireTypeBits) | wireType
}

function readMessage(reader: Reader, end: number, fields: ReadonlyMap<number, FieldReader>, message: DecodedMessage): DecodedMessage {
  while (reader.pos < end) {
    const tag = reader.uint32()
    const readField = fields.get(tag)
    if (readField === undefined) reader.skipType(tag & wireTypeMask)
    else readField(reader, message)
  }
  if (reader.pos !== end) throw new RangeError('embedded message exceeds its declared length')
  return message
}

function readEmbedded(reader: Reader, fields: ReadonlyMap<number, FieldReader>, message: DecodedMessage = {}): DecodedMessage {
  const length = reader.uint32()
  const end = reader.pos + length
  if (end > reader.len) throw new RangeError('embedded message exceeds the request')
  return readMessage(reader, end, fields, message)
}

function stringField(name: string): FieldReader {
  return (reader, message) => {
    message[name] = reader.string()
  }
}

function bytesField(name: string): FieldReader {
  return (reader, message) => {
    message[name] = reader.bytes()
  }
}

function integerField(name: string): FieldReader {
  return (reader, message) => {
    message[name] = reader.int32()
  }
}

function nanosecondsField(name: string): FieldReader {
  return (reader, message) => {
    message[name] = String(reader.fixed64())
  }
}

function append(message: DecodedMessage, name: string, entry: unknown): void {
  const entries = message[name]
  if (Array.isArray(entries)) entries.push(entry)
  else message[name] = [entry]
}

const anyValueFields: ReadonlyMap<number, FieldReader> = new Map<number, FieldReader>([
  [tagOf(1, lengthDelimited), stringField('stringValue')],
  [
    tagOf(2, varint),
    (reader, message) => {
      message['boolValue'] = reader.bool()
    }
  ],
  [
    tagOf(3, varint),
    (reader, message) => {
      message['intValue'] = String(reader.int64())
    }
  ],
  [
    tagOf(4, fixed64),
    (reader, message) => {
      message['doubleValue'] = reader.double()
    }
  ]
])

const keyValueFields: ReadonlyMap<number, FieldReader> = new Map<number, FieldReader>([
  [tagOf(1, lengthDelimited), stringField('key')],
  [
    tagOf(2, lengthDelimited),
    (reader, message) => {
      message['value'] = readEmbedded(reader, anyValueFields)
    }
  ]
])

function attributesField(tally: ExportRequestTally): FieldReader {
  return (reader, message) => {
    const attributes = message['attributes']
    if (Array.isArray(attributes) && attributes.length >= MAX_ATTRIBUTES_PER_LIST) {
      reader.skipType(lengthDelimited)
      return
    }
    tally.countAttributes(1)
    append(message, 'attributes', readEmbedded(reader, keyValueFields, { key: '' }))
  }
}

const statusFields: ReadonlyMap<number, FieldReader> = new Map<number, FieldReader>([
  [tagOf(2, lengthDelimited), stringField('message')],
  [tagOf(3, varint), integerField('code')]
])

const scopeFields: ReadonlyMap<number, FieldReader> = new Map<number, FieldReader>([
  [tagOf(1, lengthDelimited), stringField('name')],
  [tagOf(2, lengthDelimited), stringField('version')]
])

function requestFields(tally: ExportRequestTally): ReadonlyMap<number, FieldReader> {
  const readAttributes = attributesField(tally)
  const spanFields = new Map<number, FieldReader>([
    [tagOf(1, lengthDelimited), bytesField('traceId')],
    [tagOf(2, lengthDelimited), bytesField('spanId')],
    [tagOf(4, lengthDelimited), bytesField('parentSpanId')],
    [tagOf(5, lengthDelimited), stringField('name')],
    [tagOf(6, varint), integerField('kind')],
    [tagOf(7, fixed64), nanosecondsField('startTimeUnixNano')],
    [tagOf(8, fixed64), nanosecondsField('endTimeUnixNano')],
    [tagOf(9, lengthDelimited), readAttributes],
    [
      tagOf(15, lengthDelimited),
      (reader, message) => {
        message['status'] = readEmbedded(reader, statusFields)
      }
    ]
  ])
  const resourceFields = new Map<number, FieldReader>([[tagOf(1, lengthDelimited), readAttributes]])
  const scopeSpansFields = new Map<number, FieldReader>([
    [
      tagOf(1, lengthDelimited),
      (reader, message) => {
        message['scope'] = readEmbedded(reader, scopeFields)
      }
    ],
    [
      tagOf(2, lengthDelimited),
      (reader, message) => {
        tally.countSpans(1)
        append(message, 'spans', readEmbedded(reader, spanFields))
      }
    ]
  ])
  const resourceSpansFields = new Map<number, FieldReader>([
    [
      tagOf(1, lengthDelimited),
      (reader, message) => {
        message['resource'] = readEmbedded(reader, resourceFields)
      }
    ],
    [
      tagOf(2, lengthDelimited),
      (reader, message) => {
        tally.countScopeSpans(1)
        append(message, 'scopeSpans', readEmbedded(reader, scopeSpansFields))
      }
    ]
  ])
  return new Map<number, FieldReader>([
    [
      tagOf(1, lengthDelimited),
      (reader, message) => {
        tally.countResourceSpans(1)
        append(message, 'resourceSpans', readEmbedded(reader, resourceSpansFields))
      }
    ]
  ])
}

export function readExportRequest(bytes: Uint8Array): DecodedMessage {
  const reader = protobuf.Reader.create(bytes)
  return readMessage(reader, reader.len, requestFields(new ExportRequestTally()), { resourceSpans: [] })
}
