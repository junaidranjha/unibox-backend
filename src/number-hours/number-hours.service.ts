import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { type NumberHours } from '@prisma/client';
import { isTimeZone } from 'src/common/clock';
import { PrismaService } from 'src/prisma/prisma.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import type { NumberHoursDto } from './dto/number-hours.dto';
import { daysOffOf, localTime, weekOf, wrongDay, type DaysOff } from './working-hours';

/** What owners and admins choose for a number. Everybody who sees the number may read it, with the number. */
@Injectable()
export class NumberHoursService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeGateway,
  ) {}

  async save(organizationId: string, whatsappNumberId: string, dto: NumberHoursDto): Promise<void> {
    const { isOn, timeZone, week, daysOff, welcome, away, version } = dto;
    const saved = await this.prisma.numberHours.findFirst({ where: { whatsappNumberId, whatsappNumber: { organizationId } } });
    const problem = (isOn && week.filter((d) => d.open).map(wrongDay).find(Boolean)) || problemOf(dto, saved ? daysOffOf(saved) : []);
    if (problem) throw new BadRequestException(problem);
    if (!(await this.prisma.whatsAppNumber.count({ where: { id: whatsappNumberId, organizationId } }))) {
      throw new NotFoundException('WhatsApp number not found');
    }
    const data = {
      isOn,
      timeZone,
      week: week.map(({ day, open, from, to, from2, to2 }) => ({ day, open, from, to, from2, to2 })),
      daysOff: daysOff.map(({ name, from, to }) => ({ name, from, to })).sort((a, b) => a.from.localeCompare(b.from)),
      welcomeOn: welcome.isOn,
      welcomeText: welcome.text,
      awayOn: away.isOn,
      awayText: away.text,
    };
    const { count } =
      version === 0
        ? await this.prisma.numberHours.createMany({ data: [{ whatsappNumberId, ...data }], skipDuplicates: true })
        : await this.prisma.numberHours.updateMany({ where: { whatsappNumberId, version }, data: { ...data, version: { increment: 1 } } });
    if (count === 0) throw new ConflictException('Somebody else has changed this meanwhile');
    this.realtime.emitNumberUpdated(organizationId, whatsappNumberId);
  }
}

function problemOf({ isOn, timeZone, daysOff, welcome, away }: NumberHoursDto, saved: DaysOff[]): string | null {
  if (!isTimeZone(timeZone)) return 'This time zone is not known';
  if (daysOff.some((d) => !isDate(d.from) || !isDate(d.to))) return 'This day does not exist';
  if (daysOff.some((d) => d.to < d.from)) return 'The last day is before the first.';
  const key = (d: DaysOff): string => `${d.from} ${d.to}`;
  if (new Set(daysOff.map(key)).size < daysOff.length) return 'The same days off are in the list twice.';
  // Those from before stay in the list, and must not stand in the way of a change.
  const before = new Set(saved.map(key));
  const today = localTime({ timeZone }, new Date()).slice(0, 10);
  if (daysOff.some((d) => d.to < today && !before.has(key(d)))) return 'This day is over.';
  // Without hours the away message is not used, and the page does not show it.
  if ((welcome.isOn && !welcome.text) || (isOn && away.isOn && !away.text)) return 'Write a message, or turn it off.';
  return null;
}

/** Not 31 February, which JavaScript takes for a day in March. */
const isDate = (day: string): boolean => new Date(`${day}T00:00Z`).getTime() > 0 && new Date(`${day}T00:00Z`).toISOString().startsWith(day);

export const hoursDto = (h: NumberHours): NumberHoursDto => ({
  isOn: h.isOn,
  timeZone: h.timeZone,
  week: weekOf(h),
  daysOff: daysOffOf(h),
  welcome: { isOn: h.welcomeOn, text: h.welcomeText },
  away: { isOn: h.awayOn, text: h.awayText },
  version: h.version,
});
