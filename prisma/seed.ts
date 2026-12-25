import {
  ConversationStatus,
  MessageDirection,
  MessageStatus,
  MessageType,
  PrismaClient,
  Role,
} from '@prisma/client';
import * as argon2 from 'argon2';

const prisma = new PrismaClient();
/** `postgres` is the database's name inside Docker Compose. */
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]', 'postgres'];

async function main(): Promise<void> {
  // These logins and their password are public.
  if (process.env.NODE_ENV === 'production') throw new Error('Demo data is not for production');
  const { hostname } = new URL(process.env.DATABASE_URL ?? '');
  if (!LOCAL_HOSTS.includes(hostname) && process.env.SEED_REMOTE_DATABASE !== 'true') {
    throw new Error(`${hostname} is not a local database. Set SEED_REMOTE_DATABASE=true if you are sure`);
  }
  const passwordHash = await argon2.hash('password123');

  const org = await prisma.organization.upsert({
    where: { slug: 'acme' },
    create: { name: 'Acme Inc', slug: 'acme' },
    update: {},
  });

  const owner = await prisma.user.upsert({
    where: { email: 'owner@acme.test' },
    create: { email: 'owner@acme.test', name: 'Olivia Owner', passwordHash },
    update: { passwordHash },
  });
  const agent = await prisma.user.upsert({
    where: { email: 'agent@acme.test' },
    create: { email: 'agent@acme.test', name: 'Alex Agent', passwordHash },
    update: { passwordHash },
  });

  await prisma.membership.upsert({
    where: { organizationId_userId: { organizationId: org.id, userId: owner.id } },
    create: { organizationId: org.id, userId: owner.id, role: Role.OWNER },
    update: { role: Role.OWNER },
  });
  await prisma.membership.upsert({
    where: { organizationId_userId: { organizationId: org.id, userId: agent.id } },
    create: { organizationId: org.id, userId: agent.id, role: Role.AGENT },
    update: { role: Role.AGENT },
  });

  const number = await prisma.whatsAppNumber.upsert({
    where: { phoneNumberId: 'demo-phone-number-id' },
    create: {
      organizationId: org.id,
      phoneNumberId: 'demo-phone-number-id',
      wabaId: 'demo-waba-id',
      displayPhone: '+14155550123',
      displayName: 'Acme Support',
      accessToken: 'demo-access-token',
    },
    update: {},
  });

  await prisma.numberAssignment.upsert({
    where: { whatsappNumberId_userId: { whatsappNumberId: number.id, userId: agent.id } },
    create: { organizationId: org.id, whatsappNumberId: number.id, userId: agent.id },
    update: {},
  });

  const demoContacts = [
    { waId: '14151234567', name: 'Jane Customer' },
    { waId: '14157654321', name: 'John Buyer' },
  ];

  for (const c of demoContacts) {
    const contact = await prisma.contact.upsert({
      where: { organizationId_waId: { organizationId: org.id, waId: c.waId } },
      create: { organizationId: org.id, waId: c.waId, name: c.name, profileName: c.name },
      update: {},
    });

    const conversation = await prisma.conversation.upsert({
      where: { whatsappNumberId_contactId: { whatsappNumberId: number.id, contactId: contact.id } },
      create: {
        organizationId: org.id,
        whatsappNumberId: number.id,
        contactId: contact.id,
        status: ConversationStatus.OPEN,
        unreadCount: 1,
      },
      update: {},
    });

    await prisma.message.createMany({
      data: [
        {
          organizationId: org.id,
          conversationId: conversation.id,
          direction: MessageDirection.INBOUND,
          type: MessageType.TEXT,
          text: 'Hi there! I have a question about my order.',
          status: MessageStatus.DELIVERED,
          waMessageId: `wamid.seed.${contact.id}.in`,
        },
        {
          organizationId: org.id,
          conversationId: conversation.id,
          direction: MessageDirection.OUTBOUND,
          type: MessageType.TEXT,
          text: 'Hi! Happy to help — what\'s your order number?',
          status: MessageStatus.SENT,
          sentByUserId: owner.id,
          waMessageId: `wamid.seed.${contact.id}.out`,
        },
      ],
      skipDuplicates: true,
    });

    // The list shows the newest message through this pointer. Real chats keep theirs.
    const last = await prisma.message.findFirstOrThrow({
      where: { conversationId: conversation.id },
      orderBy: [{ createdAt: 'desc' }, { direction: 'desc' }],
    });
    await prisma.conversation.update({
      where: { id: conversation.id },
      data: { lastMessageId: last.id, lastMessageAt: last.createdAt, lastMessagePreview: last.text },
    });
  }

  // eslint-disable-next-line no-console
  console.log('Seeded:');
  // eslint-disable-next-line no-console
  console.log('  owner@acme.test / password123   (OWNER)');
  // eslint-disable-next-line no-console
  console.log('  agent@acme.test / password123   (AGENT)');
}

main()
  .catch((e) => {
    // eslint-disable-next-line no-console
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
