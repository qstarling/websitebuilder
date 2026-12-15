/**
 * A DNS server on 127.0.0.1 for the browser tests, which pb-api asks with `-dns-resolver`: it answers TXT queries with
 * the records a test sets, and NXDOMAIN for any other name, so a domain is verified without a network. The Go tests'
 * `internal/domains/dnstest` does the same for pb-api's own tests.
 */

import { createSocket, type Socket } from 'node:dgram';

const TXT = 16;
const NXDOMAIN = 3;

export interface DnsStub {
  /** `host:port`, for `-dns-resolver`. */
  address: string;
  /** Sets `name`'s TXT records; none removes the name, which then answers NXDOMAIN. */
  setTxt(name: string, ...values: string[]): void;
  close(): Promise<void>;
}

/** The question's name and type, and where the question ends; null for a packet that is not one query. */
function readQuestion(query: Buffer): { name: string; type: number; end: number } | null {
  if (query.length < 12 || query.readUInt16BE(4) !== 1) return null;
  const labels: string[] = [];
  let at = 12;
  while (at < query.length && query[at] !== 0) {
    const length = query[at]!;
    labels.push(query.toString('latin1', at + 1, at + 1 + length));
    at += 1 + length;
  }
  if (at + 5 > query.length) return null;
  return { name: labels.join('.').toLowerCase(), type: query.readUInt16BE(at + 1), end: at + 5 };
}

/** The answer to `query`: the records `records` has for its name, NOERROR with none for another type, or NXDOMAIN. */
function answer(query: Buffer, records: ReadonlyMap<string, string[]>): Buffer | null {
  const question = readQuestion(query);
  if (!question) return null;
  const values = records.get(question.name);
  const answers = question.type === TXT ? values ?? [] : [];
  const header = Buffer.alloc(12);
  header.writeUInt16BE(query.readUInt16BE(0), 0);
  // A response, authoritative, recursion as asked and available, and its code.
  header.writeUInt16BE(0x8000 | 0x0400 | (query.readUInt16BE(2) & 0x0100) | 0x0080 | (values ? 0 : NXDOMAIN), 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(answers.length, 6);
  // One string per record: the values tests set are well under 255 bytes.
  const encoded = answers.map((value) => {
    const text = Buffer.from(value, 'utf8');
    const fixed = Buffer.alloc(12);
    // The name is the question's (a pointer to offset 12), then type, class IN, a TTL of 0 and the data's length.
    fixed.writeUInt16BE(0xc00c, 0);
    fixed.writeUInt16BE(TXT, 2);
    fixed.writeUInt16BE(1, 4);
    fixed.writeUInt32BE(0, 6);
    fixed.writeUInt16BE(text.length + 1, 10);
    return Buffer.concat([fixed, Buffer.from([text.length]), text]);
  });
  return Buffer.concat([header, query.subarray(12, question.end), ...encoded]);
}

export async function startDnsStub(): Promise<DnsStub> {
  const records = new Map<string, string[]>();
  const socket: Socket = createSocket('udp4');
  socket.on('message', (query, from) => {
    const reply = answer(query, records);
    if (reply) socket.send(reply, from.port, from.address);
  });
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
  return {
    address: `127.0.0.1:${socket.address().port}`,
    setTxt(name, ...values) {
      if (values.length === 0) records.delete(name.toLowerCase());
      else records.set(name.toLowerCase(), values);
    },
    close: () => new Promise((resolve) => socket.close(() => resolve())),
  };
}
