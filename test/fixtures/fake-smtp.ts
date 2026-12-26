import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';

export interface ReceivedMail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

/** `cut`: takes the mail, but the line breaks before it says so. */
export type SmtpMode = 'ok' | 'busy' | 'refuse' | 'cut' | 'no login' | 'not this sender' | 'no greeting' | 'quota';

const decode = (part: string): string =>
  Buffer.from(
    part.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))),
    'latin1',
  ).toString('utf8');
const word = (text: string): string =>
  text.replace(/\?=\s+=\?/g, '?==?').replace(/=\?UTF-8\?([QB])\?(.*?)\?=/gi, (_, kind: string, value: string) =>
    kind.toUpperCase() === 'B' ? Buffer.from(value, 'base64').toString() : decode(value.replace(/_/g, ' ')),
  );

/** A mail server on this computer that keeps what it gets. Nothing leaves it. */
export class FakeSmtp {
  mails: ReceivedMail[] = [];
  mode: SmtpMode = 'ok';
  onMail?: (mail: ReceivedMail) => Promise<void> | void;
  private server?: Server;
  private readonly sockets = new Set<Socket>();
  port = 0;

  async start(): Promise<void> {
    this.server = createServer((socket) => this.serve(socket));
    await new Promise<void>((done) => this.server!.listen(this.port, '127.0.0.1', done));
    this.port = (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise((done) => this.server!.close(done));
  }

  private serve(socket: Socket): void {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket)).on('error', () => undefined);
    const say = (line: string): void => void socket.write(`${line}\r\n`);
    let buffer = '';
    let to = '';
    let isBody = false;
    say(this.mode === 'no greeting' ? '554 nobody here' : '220 made-up');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      void (async () => {
        for (;;) {
          const end = buffer.indexOf(isBody ? '\r\n.\r\n' : '\r\n');
          if (end < 0) return;
          const text = buffer.slice(0, end);
          buffer = buffer.slice(end + (isBody ? 5 : 2));
          if (isBody) {
            isBody = false;
            const mail = this.parse(to, text);
            this.mails.push(mail);
            const { mode } = this;
            await this.onMail?.(mail);
            if (mode === 'cut') return void socket.destroy();
            if (mode === 'quota') {
              this.mails.pop(); // refused like Resend does it: only after the whole email
              say('550 You have reached your daily email sending quota.');
              continue;
            }
            say('250 taken');
          } else if (/^RCPT/i.test(text)) {
            to = /<(.*)>/.exec(text)![1];
            say(this.mode === 'busy' ? '451 not now' : this.mode === 'refuse' ? `550 no such person: ${to}` : '250 ok');
          } else if (/^DATA/i.test(text)) {
            isBody = true;
            say('354 go on');
          } else if (/^EHLO/i.test(text)) say('250-made-up\r\n250 AUTH PLAIN');
          else if (/^AUTH/i.test(text)) say(this.mode === 'no login' ? '535 wrong password' : '235 come in');
          else if (/^MAIL/i.test(text)) say(this.mode === 'not this sender' ? '550 not this sender' : '250 ok');
          else if (/^QUIT/i.test(text)) return void socket.end('221 bye\r\n');
          else say('250 ok');
        }
      })();
    });
  }

  private parse(to: string, raw: string): ReceivedMail {
    const [head, ...rest] = raw.split('\r\n\r\n');
    const subject = word(/^Subject: ((?:.*)(?:\r\n[ \t].*)*)/m.exec(head)![1].replace(/\r\n[ \t]/g, ' '));
    const parts = rest.join('\r\n\r\n').split(/\r\n--.*\r\n/);
    const body = (type: string): string => {
      const part = parts.find((p) => p.includes(`text/${type}`)) ?? raw;
      const [, ...lines] = part.split('\r\n\r\n');
      const text = lines.join('\r\n\r\n');
      return /base64/.test(part) ? Buffer.from(text, 'base64').toString() : decode(text);
    };
    return { to, subject, text: body('plain').replace(/\r\n/g, '\n'), html: body('html') };
  }
}
