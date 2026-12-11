require('dotenv').config();
const fs = require('fs');
const path = require('path');
const {
  Client, GatewayIntentBits, Partials, EmbedBuilder, SlashCommandBuilder,
  PermissionFlagsBits, ChannelType, Events, MessageFlags, REST, Routes,
  ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder,
  ModalBuilder, TextInputBuilder, TextInputStyle,
} = require('discord.js');
const { MongoClient } = require('mongodb');
const {
  joinVoiceChannel, getVoiceConnection, VoiceConnectionStatus, entersState,
} = require('@discordjs/voice');

const { TOKEN, CLIENT_ID, GUILD_ID, MONGODB_URI } = process.env;
if (!TOKEN || !CLIENT_ID || !MONGODB_URI) {
  console.error('Missing TOKEN, CLIENT_ID or MONGODB_URI in environment variables.');
  process.exit(1);
}

/* ---------- storage (MongoDB) ---------- */
let mongoClient;
let settingsCol;
let dutyRecordsCol;
const cache = new Map();
const dutyTimers = new Map();
const activeDutyRestores = new Set();
const dmAllJobs = new Map();
const defaultBannerPath = path.join(__dirname, 'public', 'ticket-banner.jpg');

async function connectDb() {
  mongoClient = new MongoClient(MONGODB_URI);
  await mongoClient.connect();
  const db = mongoClient.db(process.env.MONGODB_DB || 'discordbot');
  settingsCol = db.collection('guild_settings');
  dutyRecordsCol = db.collection('staff_duty_roles');
  for (const doc of await settingsCol.find().toArray()) cache.set(doc._id, doc);
  console.log(`MongoDB connected (${cache.size} saved server settings)`);
}

const getSettings = id => cache.get(id) || {};
async function setSetting(id, fields) {
  cache.set(id, { ...getSettings(id), ...fields });
  await settingsCol.updateOne({ _id: id }, { $set: fields }, { upsert: true });
}
async function unsetSetting(id, field) {
  const cur = { ...getSettings(id) };
  delete cur[field];
  cache.set(id, cur);
  await settingsCol.updateOne({ _id: id }, { $unset: { [field]: '' } }, { upsert: true });
}

/* ---------- client ---------- */
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,        // privileged: needed for /dmall + join/leave logs
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,      // privileged: needed to log message content
    GatewayIntentBits.GuildVoiceStates,
  ],
  partials: [Partials.Message, Partials.Channel],
});

/* ---------- channel type filters ---------- */
const TEXT_CHANNEL_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement];
const VOICE_CHANNEL_TYPES = [ChannelType.GuildVoice, ChannelType.GuildStageVoice];
const CATEGORY_CHANNEL_TYPES = [ChannelType.GuildCategory];

/* ---------- commands ---------- */
const staffDutyPanelCommand = new SlashCommandBuilder()
  .setName('staff-duty-panel')
  .setDescription('Create a Staff Duty (Off Duty / Reset Roles) panel')
  .addChannelOption(o => o
    .setName('channel')
    .setDescription('Text channel where to post the panel')
    .addChannelTypes(...TEXT_CHANNEL_TYPES)
    .setRequired(true));

for (let i = 1; i <= 10; i++) {
  staffDutyPanelCommand.addRoleOption(o => o
    .setName(`role_${i}`)
    .setDescription(i === 1 ? 'First staff role to remove and restore' : `Additional staff role ${i}`)
    .setRequired(i === 1));
}

staffDutyPanelCommand
  .addAttachmentOption(o => o.setName('banner').setDescription('Optional panel banner image'))
  .addChannelOption(o => o
    .setName('receipt_channel')
    .setDescription('Optional text channel for accepted Off Duty receipts (defaults to panel channel)')
    .addChannelTypes(...TEXT_CHANNEL_TYPES))
  .addStringOption(o => o.setName('footer').setDescription('Optional custom footer text'))
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild);

const ticketPanelCommand = new SlashCommandBuilder()
  .setName('ticket-panel')
  .setDescription('Post the support ticket panel')
  .addChannelOption(o => o
    .setName('channel')
    .setDescription('Text channel where the ticket panel will be posted')
    .addChannelTypes(...TEXT_CHANNEL_TYPES)
    .setRequired(true))
  .addChannelOption(o => o
    .setName('open_category')
    .setDescription('Category for open tickets')
    .addChannelTypes(...CATEGORY_CHANNEL_TYPES)
    .setRequired(true))
  .addChannelOption(o => o
    .setName('closed_category')
    .setDescription('Category for closed tickets')
    .addChannelTypes(...CATEGORY_CHANNEL_TYPES)
    .setRequired(true))
  .addRoleOption(o => o
    .setName('staff_role')
    .setDescription('Role that can view and manage tickets')
    .setRequired(true))
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild);

const commands = [
  staffDutyPanelCommand,
  ticketPanelCommand,

  new SlashCommandBuilder().setName('dm').setDescription('Send a DM to a member')
    .addUserOption(o => o.setName('user').setDescription('Who to DM').setRequired(true))
    .addStringOption(o => o.setName('message').setDescription('Message (use \\n for new line)').setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),

  new SlashCommandBuilder().setName('dmall').setDescription('DM every member (or everyone with a role)')
    .addStringOption(o => o.setName('message').setDescription('Message (use \\n for new line)').setRequired(true))
    .addRoleOption(o => o.setName('role').setDescription('Only members with this role'))
    .addBooleanOption(o => o.setName('embed').setDescription('Send as an embed'))
    .addIntegerOption(o => o.setName('delay').setDescription('Delay between DMs in ms (default 2000)').setMinValue(1000).setMaxValue(10000))
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder().setName('embed').setDescription('Send a custom embed')
    .addStringOption(o => o.setName('description').setDescription('Embed text (use \\n for new line)').setRequired(true))
    .addStringOption(o => o.setName('title').setDescription('Embed title'))
    .addStringOption(o => o.setName('color').setDescription('Hex color, e.g. #ff0000'))
    .addStringOption(o => o.setName('footer').setDescription('Footer text'))
    .addAttachmentOption(o => o.setName('image').setDescription('Big image'))
    .addAttachmentOption(o => o.setName('thumbnail').setDescription('Small image'))
    .addChannelOption(o => o
      .setName('channel')
      .setDescription('Where to send it')
      .addChannelTypes(...TEXT_CHANNEL_TYPES))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),

  new SlashCommandBuilder().setName('say').setDescription('Make the bot say something')
    .addStringOption(o => o.setName('message').setDescription('Message (use \\n for new line)').setRequired(true))
    .addChannelOption(o => o
      .setName('channel')
      .setDescription('Where to send it')
      .addChannelTypes(...TEXT_CHANNEL_TYPES))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),

  new SlashCommandBuilder().setName('join').setDescription('Join a voice channel and stay there 24/7')
    .addChannelOption(o => o
      .setName('channel')
      .setDescription('Voice channel (default: yours)')
      .addChannelTypes(...VOICE_CHANNEL_TYPES))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

  new SlashCommandBuilder().setName('leave').setDescription('Leave the voice channel')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

  new SlashCommandBuilder().setName('setlogs').setDescription('Set the channel where logs are sent')
    .addChannelOption(o => o
      .setName('channel')
      .setDescription('Log channel')
      .addChannelTypes(...TEXT_CHANNEL_TYPES)
      .setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
].map(c => c.toJSON());

async function registerCommandsForGuild(rest, guild) {
  await rest.put(Routes.applicationGuildCommands(CLIENT_ID, guild.id), { body: commands });
  console.log(`[COMMANDS] Synced ${commands.length} commands instantly for "${guild.name}" (${guild.id})`);
}

async function registerCommands() {
  const rest = new REST({ version: '10' }).setToken(TOKEN);
  const tp = commands.find(c => c.name === 'ticket-panel');
  if (tp) {
    console.log('[COMMANDS] ticket-panel options:', tp.options.map(o => `${o.name}:${JSON.stringify(o.channel_types || o.type)}`).join(', '));
  }

  // Register directly per guild by default so changes (like category filters) apply INSTANTLY
  // and clear stale global commands so Discord never shows old cached versions.
  if (!/^true$/i.test(process.env.USE_GLOBAL_COMMANDS || '')) {
    await rest.put(Routes.applicationCommands(CLIENT_ID), { body: [] }).catch(err => {
      console.warn('[COMMANDS] Could not clear global commands:', err.message);
    });
    console.log('[COMMANDS] Cleared stale global commands');

    const guildId = GUILD_ID?.trim();
    if (guildId && /^\d+$/.test(guildId) && client.guilds.cache.has(guildId)) {
      await registerCommandsForGuild(rest, client.guilds.cache.get(guildId));
      return;
    }

    for (const guild of client.guilds.cache.values()) {
      await registerCommandsForGuild(rest, guild).catch(err => {
        console.error(`[COMMANDS] Failed for guild ${guild.id}:`, err.message);
      });
    }
    return;
  }

  await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
  console.log(`[COMMANDS] Registered ${commands.length} global commands`);
}

/* ---------- helpers ---------- */
const nl = s => s.replace(/\\n/g, '\n');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const parseColor = c => (c && /^#?[0-9a-f]{6}$/i.test(c.trim()) ? parseInt(c.replace('#', ''), 16) : 0x5865f2);
const ephemeral = { flags: MessageFlags.Ephemeral };
const dutyRecordId = (guildId, memberId) => `${guildId}:${memberId}`;

const fetchChannelSafe = async (guild, id) => {
  if (!id) return null;
  return guild.channels.cache.get(id) || guild.channels.fetch(id).catch(() => null);
};

const fetchRoleSafe = async (guild, id) => {
  if (!id) return null;
  return guild.roles.cache.get(id) || guild.roles.fetch(id).catch(() => null);
};

const ticketTypes = [
  { label: 'Order Products', value: 'order', emoji: '🛒', description: 'Questions about products, orders or payment.' },
  { label: 'Partnership', value: 'partnership', emoji: '🤝', description: 'Business and partnership inquiries.' },
  { label: 'Support Technique', value: 'support', emoji: '🛠️', description: 'Get help with a technical issue.' },
];

function createTicketPanel() {
  const embed = new EmbedBuilder()
    .setColor(0xe32636)
    .setTitle('🔥 Welcome to N2XT Ticket Center 🔥')
    .setDescription('Get dedicated support in just a few clicks.\n\nSelect the ticket type below and our team will help you.')
    .addFields(
      { name: '🛒 ORDER PRODUCTS', value: 'Pick your product • Select payment • Done easily.' },
      { name: '🤝 PARTNERSHIP', value: 'Contact us for business and partnership inquiries.' },
      { name: '🛠️ SUPPORT TECHNIQUE', value: 'Need help? Open a support ticket.' },
    )
    .setFooter({ text: 'N2XT Esports • Support Center' });

  const files = [];
  if (fs.existsSync(defaultBannerPath)) {
    embed.setImage('attachment://ticket-banner.jpg');
    files.push({ attachment: defaultBannerPath, name: 'ticket-banner.jpg' });
  }

  const menu = new StringSelectMenuBuilder()
    .setCustomId('ticket:type')
    .setPlaceholder('Select ticket type')
    .addOptions(ticketTypes.map(type => ({
      label: type.label,
      value: type.value,
      emoji: type.emoji,
      description: type.description,
    })));
  return {
    embeds: [embed],
    components: [new ActionRowBuilder().addComponents(menu)],
    files,
  };
}

function ticketControls(closed = false) {
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(closed ? 'ticket:reopen' : 'ticket:close')
      .setLabel(closed ? 'Reopen Ticket' : 'Close Ticket')
      .setEmoji(closed ? '🔓' : '🔒')
      .setStyle(closed ? ButtonStyle.Success : ButtonStyle.Danger),
  );
  if (closed) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId('ticket:delete')
        .setLabel('Delete Ticket')
        .setEmoji('🗑️')
        .setStyle(ButtonStyle.Secondary),
    );
  }
  return [row];
}

function getTicketInfo(channel) {
  const match = /^ticket-owner=(\d{15,25});type=([a-z0-9-]+)$/.exec(channel?.topic || '');
  return match ? { ownerId: match[1], type: match[2] } : null;
}

function ticketChannelName(type, username) {
  const memberName = username.normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
    .slice(0, 40) || 'member';
  return `ticket-${type}-${memberName}`.slice(0, 100);
}

function scheduleDutyRestoration(record) {
  clearTimeout(dutyTimers.get(record._id));
  const delay = Math.min(2_147_000_000, Math.max(0, new Date(record.expiresAt).getTime() - Date.now()));
  const timer = setTimeout(async () => {
    dutyTimers.delete(record._id);
    try {
      const restored = await restoreDutyRecord(record._id);
      if (restored?.member) {
        sendLog(restored.guild, logEmbed('🔓 Staff roles restored',
          `**User:** ${restored.member}\n**Roles:** ${restored.roles.map(role => role.name).join(', ') || 'None'}`, 0x57f287));
      }
    } catch (error) {
      console.error(`Could not restore staff roles for ${record._id}:`, error.message);
      scheduleDutyRestoration({ ...record, expiresAt: new Date(Date.now() + 5 * 60_000) });
    }
  }, delay);
  dutyTimers.set(record._id, timer);
}

async function restoreDutyRecord(id, force = false) {
  if (activeDutyRestores.has(id)) return null;
  activeDutyRestores.add(id);
  try {
    const record = await dutyRecordsCol.findOne({ _id: id });
    if (!record) return null;
    if (!force && new Date(record.expiresAt).getTime() > Date.now()) {
      scheduleDutyRestoration(record);
      return null;
    }
    const guild = client.guilds.cache.get(record.guildId);
    if (!guild) {
      scheduleDutyRestoration({ ...record, expiresAt: new Date(Date.now() + 5 * 60_000) });
      return null;
    }
    const member = await guild.members.fetch(record.memberId).catch(error => {
      if (error.code === 10007) return null;
      throw error;
    });
    if (!member) {
      await dutyRecordsCol.deleteOne({ _id: id });
      clearTimeout(dutyTimers.get(id));
      dutyTimers.delete(id);
      return { guild, member: null, roles: [] };
    }
    await guild.roles.fetch().catch(() => null);
    const roles = record.roleIds.map(roleId => guild.roles.cache.get(roleId)).filter(Boolean);
    const unmanageable = roles.filter(role => !role.editable);
    if (unmanageable.length) {
      throw new Error(`Bot cannot manage saved roles: ${unmanageable.map(role => role.name).join(', ')}`);
    }
    if (roles.length) await member.roles.add(roles, 'Staff duty period ended or roles reset by staff');
    await dutyRecordsCol.deleteOne({ _id: id });
    clearTimeout(dutyTimers.get(id));
    dutyTimers.delete(id);
    return { guild, member, roles };
  } finally {
    activeDutyRestores.delete(id);
  }
}

async function scheduleSavedDutyRestorations() {
  for (const record of await dutyRecordsCol.find().toArray()) scheduleDutyRestoration(record);
}

async function createDutyPanel(guild, bannerAttachment = null, customFooter = null) {
  const iconUrl = guild.iconURL() || client.user?.displayAvatarURL() || undefined;
  const embed = new EmbedBuilder()
    .setColor(0xb91c1c)
    .setAuthor({ name: guild.name, iconURL: iconUrl })
    .setTitle('🛡️ Staff Duty Panel')
    .setDescription('Clique sur le bouton ci-dessous pour envoyer une demande d’Off Duty.')
    .setFooter({ text: (customFooter || `</> Coded By ${guild.name} </>`).slice(0, 2048) });

  if (iconUrl) embed.setThumbnail(iconUrl);

  const files = [];
  if (bannerAttachment?.url) {
    try {
      const res = await fetch(bannerAttachment.url, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buffer = Buffer.from(await res.arrayBuffer());
      const extMatch = /\.(png|jpe?g|gif|webp)$/i.exec(bannerAttachment.name || '');
      const fileName = `duty-banner${extMatch ? extMatch[0].toLowerCase() : '.png'}`;
      embed.setImage(`attachment://${fileName}`);
      files.push({ attachment: buffer, name: fileName });
    } catch {
      embed.setImage(bannerAttachment.url);
    }
  } else if (fs.existsSync(defaultBannerPath)) {
    embed.setImage('attachment://ticket-banner.jpg');
    files.push({ attachment: defaultBannerPath, name: 'ticket-banner.jpg' });
  }

  const buttons = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('staff-duty:off')
      .setEmoji('🔒')
      .setLabel('Off Duty')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId('staff-duty:reset')
      .setEmoji('🔄')
      .setLabel('Reset Roles')
      .setStyle(ButtonStyle.Secondary),
  );
  return { embeds: [embed], components: [buttons], files };
}

function createDutyModal(kind) {
  if (kind === 'off') {
    return new ModalBuilder().setCustomId('staff-duty:off-modal').setTitle('Off Duty Request')
      .addComponents(
        new ActionRowBuilder().addComponents(new TextInputBuilder()
          .setCustomId('reason').setLabel('Raison').setStyle(TextInputStyle.Paragraph)
          .setRequired(true).setMaxLength(4000)),
        new ActionRowBuilder().addComponents(new TextInputBuilder()
          .setCustomId('duration').setLabel('Duration (days)').setStyle(TextInputStyle.Short)
          .setPlaceholder('ex: 2').setRequired(true).setMaxLength(3)),
      );
  }
  return new ModalBuilder().setCustomId('staff-duty:reset-modal').setTitle('Reset Member Roles')
    .addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder()
      .setCustomId('member-id').setLabel('Member ID').setStyle(TextInputStyle.Short)
      .setPlaceholder('Discord member ID').setRequired(true).setMaxLength(25)));
}

async function runDmAll(guild, { message, role, asEmbed, delay = 2000, onProgress }) {
  const all = await guild.members.fetch();
  const targets = [...all.filter(m => !m.user.bot && (!role || m.roles.cache.has(role.id))).values()];
  const payload = asEmbed
    ? { embeds: [new EmbedBuilder().setDescription(message.slice(0, 4096)).setColor(0x5865f2).setFooter({ text: guild.name, iconURL: guild.iconURL() ?? undefined })] }
    : { content: message.slice(0, 2000) };
  let sent = 0, failed = 0;
  onProgress?.(0, targets.length, 0, 0);
  for (let i = 0; i < targets.length; i++) {
    await targets[i].send(payload).then(() => sent++).catch(() => failed++);
    if ((i + 1) % 20 === 0 || i + 1 === targets.length) onProgress?.(i + 1, targets.length, sent, failed);
    await sleep(delay);
  }
  return { sent, failed, total: targets.length };
}

async function sendLog(guild, embed) {
  const id = getSettings(guild.id).logChannelId;
  if (!id) return;
  const ch = await guild.channels.fetch(id).catch(() => null);
  if (ch?.isTextBased()) ch.send({ embeds: [embed.setTimestamp()] }).catch(() => {});
}
const logEmbed = (title, desc, color = 0x5865f2) => new EmbedBuilder().setTitle(title).setDescription(desc).setColor(color);

/* ---------- 24/7 voice ---------- */
function connectVoice(guild, channelId) {
  const existing = getVoiceConnection(guild.id);
  if (existing && existing.state.status !== VoiceConnectionStatus.Destroyed) existing.destroy();

  const conn = joinVoiceChannel({
    channelId,
    guildId: guild.id,
    adapterCreator: guild.voiceAdapterCreator,
    selfDeaf: true,
    selfMute: false,
  });
  conn.on(VoiceConnectionStatus.Disconnected, async () => {
    try {
      await Promise.race([
        entersState(conn, VoiceConnectionStatus.Signalling, 5_000),
        entersState(conn, VoiceConnectionStatus.Connecting, 5_000),
      ]);
    } catch {
      if (conn.state.status !== VoiceConnectionStatus.Destroyed) conn.destroy();
      const target = getSettings(guild.id).voiceChannelId;
      if (target && guild.channels.cache.has(target)) {
        setTimeout(() => connectVoice(guild, target), 5_000);
      }
    }
  });
  conn.on('error', e => console.error('Voice error:', e.message));
  return conn;
}

/* ---------- events ---------- */
client.once(Events.ClientReady, async () => {
  console.log(`Logged in as ${client.user.tag}`);
  await registerCommands().catch(console.error);
  await scheduleSavedDutyRestorations().catch(console.error);
  for (const guild of client.guilds.cache.values()) {
    const vcId = getSettings(guild.id).voiceChannelId;
    const vc = vcId ? await fetchChannelSafe(guild, vcId) : null;
    if (vc?.isVoiceBased() && vc.joinable) connectVoice(guild, vcId);
  }
});

client.on(Events.GuildCreate, async guild => {
  if (/^true$/i.test(process.env.USE_GLOBAL_COMMANDS || '')) return;
  const rest = new REST({ version: '10' }).setToken(TOKEN);
  await registerCommandsForGuild(rest, guild).catch(err => {
    console.error(`[COMMANDS] Failed for new guild ${guild.id}:`, err.message);
  });
});

client.on(Events.InteractionCreate, async interaction => {
  if (!interaction.guild) return;
  const { guild, user } = interaction;

  try {
    if (interaction.isStringSelectMenu() && interaction.customId === 'ticket:type') {
      await interaction.deferReply(ephemeral);
      const ticketType = ticketTypes.find(type => type.value === interaction.values[0]);
      const settings = getSettings(guild.id);
      const openCategory = await fetchChannelSafe(guild, settings.ticketOpenCategoryId);
      const staffRole = await fetchRoleSafe(guild, settings.ticketStaffRoleId);
      const botMember = guild.members.me;

      if (!ticketType || !openCategory || openCategory.type !== ChannelType.GuildCategory || !staffRole) {
        await interaction.editReply('❌ Ticket setup is missing or invalid. Ask a server manager to run `/ticket-panel` again.');
        return;
      }
      if (!botMember?.permissions.has(PermissionFlagsBits.ManageChannels)
        || !openCategory.permissionsFor(botMember)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ManageChannels])) {
        await interaction.editReply('❌ The bot needs View Channel and Manage Channels permission in the open tickets category.');
        return;
      }

      const existing = guild.channels.cache.find(channel => channel.parentId === openCategory.id
        && getTicketInfo(channel)?.ownerId === user.id);
      if (existing) {
        await interaction.editReply(`❌ You already have an open ticket: ${existing}`);
        return;
      }

      let ticketChannel;
      try {
        ticketChannel = await guild.channels.create({
          name: ticketChannelName(ticketType.value, user.username),
          type: ChannelType.GuildText,
          parent: openCategory.id,
          topic: `ticket-owner=${user.id};type=${ticketType.value}`,
          permissionOverwrites: [
            { id: guild.id, deny: [PermissionFlagsBits.ViewChannel] },
            {
              id: user.id,
              allow: [
                PermissionFlagsBits.ViewChannel,
                PermissionFlagsBits.SendMessages,
                PermissionFlagsBits.ReadMessageHistory,
                PermissionFlagsBits.AttachFiles,
              ],
            },
            {
              id: staffRole.id,
              allow: [
                PermissionFlagsBits.ViewChannel,
                PermissionFlagsBits.SendMessages,
                PermissionFlagsBits.ReadMessageHistory,
                PermissionFlagsBits.ManageMessages,
              ],
            },
            {
              id: botMember.id,
              allow: [
                PermissionFlagsBits.ViewChannel,
                PermissionFlagsBits.SendMessages,
                PermissionFlagsBits.ReadMessageHistory,
                PermissionFlagsBits.EmbedLinks,
                PermissionFlagsBits.ManageChannels,
                PermissionFlagsBits.ManageMessages,
              ],
            },
          ],
        });
        const embed = new EmbedBuilder()
          .setColor(0xe32636)
          .setTitle(`${ticketType.emoji} ${ticketType.label}`)
          .setDescription(`Hello ${user}, our team will be with you shortly.\nPlease describe your request in detail.`)
          .addFields(
            { name: 'Opened by', value: `${user}`, inline: true },
            { name: 'Ticket type', value: ticketType.label, inline: true },
          )
          .setTimestamp();
        await ticketChannel.send({
          content: `${user} <@&${staffRole.id}>`,
          embeds: [embed],
          components: ticketControls(),
          allowedMentions: { users: [user.id], roles: [staffRole.id] },
        });
      } catch (error) {
        if (ticketChannel) {
          await ticketChannel.delete('Ticket setup failed').catch(cleanupError => {
            console.error('Could not remove incomplete ticket channel:', cleanupError);
          });
        }
        throw error;
      }
      await interaction.editReply(`✅ Your ticket has been created: ${ticketChannel}`);
      sendLog(guild, logEmbed('🎟️ Ticket opened', `**By:** ${user}\n**Type:** ${ticketType.label}\n**Channel:** ${ticketChannel}`, 0x57f287));
      return;
    }

    if (interaction.isButton()) {
      if (interaction.customId === 'ticket:close' || interaction.customId === 'ticket:reopen') {
        await interaction.deferReply(ephemeral);
        const ticket = getTicketInfo(interaction.channel);
        const isClosing = interaction.customId === 'ticket:close';
        const settings = getSettings(guild.id);
        const destinationId = isClosing ? settings.ticketClosedCategoryId : settings.ticketOpenCategoryId;
        const destination = await fetchChannelSafe(guild, destinationId);
        const botMember = guild.members.me;
        const member = await guild.members.fetch(user.id);
        const isStaff = member.permissions.has(PermissionFlagsBits.ManageGuild)
          || member.roles.cache.has(settings.ticketStaffRoleId);

        if (!ticket || !destination || destination.type !== ChannelType.GuildCategory) {
          await interaction.editReply('❌ This ticket or its destination category is no longer configured.');
          return;
        }
        if (!botMember?.permissions.has(PermissionFlagsBits.ManageChannels)
          || !destination.permissionsFor(botMember)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ManageChannels])) {
          await interaction.editReply('❌ The bot needs View Channel and Manage Channels permission in the target ticket category.');
          return;
        }
        if ((isClosing && ticket.ownerId !== user.id && !isStaff) || (!isClosing && !isStaff)) {
          await interaction.editReply('❌ You do not have permission to do that.');
          return;
        }
        if (interaction.channel.parentId === destination.id) {
          await interaction.editReply(isClosing ? '❌ This ticket is already closed.' : '❌ This ticket is already open.');
          return;
        }

        const previousParentId = interaction.channel.parentId;
        await interaction.channel.setParent(destination.id, { lockPermissions: false });
        try {
          await interaction.channel.permissionOverwrites.edit(ticket.ownerId, {
            ViewChannel: !isClosing,
            SendMessages: !isClosing,
          });
        } catch (error) {
          if (previousParentId) {
            await interaction.channel.setParent(previousParentId, { lockPermissions: false }).catch(rollbackError => {
              console.error('Could not roll back ticket category after permission update failed:', rollbackError);
            });
          }
          throw error;
        }
        await interaction.message.edit({ components: ticketControls(isClosing) });
        await interaction.editReply(isClosing
          ? '✅ Ticket closed and moved to the closed tickets category.'
          : '✅ Ticket reopened and moved to the open tickets category.');
        sendLog(guild, logEmbed(
          isClosing ? '🔒 Ticket closed' : '🔓 Ticket reopened',
          `**By:** ${user}\n**Channel:** ${interaction.channel}`,
          isClosing ? 0xed4245 : 0x57f287,
        ));
        return;
      }

      if (interaction.customId === 'ticket:delete') {
        await interaction.deferReply(ephemeral);
        const ticket = getTicketInfo(interaction.channel);
        const settings = getSettings(guild.id);
        const botMember = guild.members.me;
        const member = await guild.members.fetch(user.id);
        const isStaff = member.permissions.has(PermissionFlagsBits.ManageGuild)
          || member.roles.cache.has(settings.ticketStaffRoleId);

        if (!ticket) {
          await interaction.editReply('❌ This channel is not a valid ticket.');
          return;
        }
        if (!isStaff) {
          await interaction.editReply('❌ Only staff can delete closed tickets.');
          return;
        }
        if (!botMember?.permissions.has(PermissionFlagsBits.ManageChannels)) {
          await interaction.editReply('❌ The bot needs the Manage Channels permission to delete tickets.');
          return;
        }

        const channelName = interaction.channel.name;
        await interaction.editReply('🗑️ Deleting ticket in 3 seconds...');
        sendLog(guild, logEmbed('🗑️ Ticket deleted', `**By:** ${user}\n**Channel:** #${channelName}\n**Owner:** <@${ticket.ownerId}>`, 0xed4245));
        setTimeout(() => {
          interaction.channel.delete(`Ticket deleted by ${user.tag}`).catch(err => {
            console.error('Could not delete ticket channel:', err.message);
          });
        }, 3000);
        return;
      }

      if (interaction.customId === 'staff-duty:off') {
        await interaction.showModal(createDutyModal('off'));
      } else if (interaction.customId === 'staff-duty:reset') {
        if (!interaction.memberPermissions.has(PermissionFlagsBits.ManageRoles)
          && !interaction.memberPermissions.has(PermissionFlagsBits.Administrator)) {
          await interaction.reply({ content: '❌ You need Manage Roles permission to reset roles.', ...ephemeral });
          return;
        }
        await interaction.showModal(createDutyModal('reset'));
      }
      return;
    }

    if (interaction.isModalSubmit()) {
      if (interaction.customId === 'staff-duty:off-modal') {
        const reason = interaction.fields.getTextInputValue('reason').trim();
        const durationRaw = interaction.fields.getTextInputValue('duration').trim();
        const duration = Number(durationRaw);
        if (!reason || !/^\d+$/.test(durationRaw) || !Number.isInteger(duration) || duration < 1 || duration > 365) {
          await interaction.reply({ content: '❌ Enter a reason and a whole number of days from 1 to 365.', ...ephemeral });
          return;
        }

        await interaction.deferReply(ephemeral);
        const settings = getSettings(guild.id);
        const roleIds = settings.staffDutyRoleIds || [];
        const member = await guild.members.fetch(user.id);
        const roles = member.roles.cache.filter(role => roleIds.includes(role.id) && role.editable);
        if (!roles.size) {
          await interaction.editReply('❌ You do not have any manageable staff roles configured on this panel.');
          return;
        }
        const id = dutyRecordId(guild.id, member.id);
        if (await dutyRecordsCol.findOne({ _id: id })) {
          await interaction.editReply('❌ You already have an active Off Duty request.');
          return;
        }

        const record = {
          _id: id,
          guildId: guild.id,
          memberId: member.id,
          roleIds: [...roles.keys()],
          reason,
          expiresAt: new Date(Date.now() + duration * 24 * 60 * 60 * 1000),
        };
        try {
          await dutyRecordsCol.insertOne(record);
        } catch (error) {
          if (error.code === 11000) {
            await interaction.editReply('❌ You already have an active Off Duty request.');
            return;
          }
          throw error;
        }

        scheduleDutyRestoration(record);
        try {
          await member.roles.remove([...roles.keys()], 'Staff Off Duty request');
        } catch (error) {
          clearTimeout(dutyTimers.get(id));
          dutyTimers.delete(id);
          await dutyRecordsCol.deleteOne({ _id: id });
          throw error;
        }

        const receipt = new EmbedBuilder()
          .setColor(0x57f287)
          .setTitle('Off Duty Request Accepted')
          .addFields(
            { name: 'User', value: `${member}`, inline: false },
            { name: 'By', value: `${user}`, inline: false },
            { name: 'Roles Before', value: roles.map(role => `${role}`).join(', ').slice(0, 1024), inline: false },
            { name: 'Duration (days)', value: String(duration), inline: false },
          )
          .setTimestamp();

        const targetChannel = settings.staffDutyReceiptChannelId
          ? (await fetchChannelSafe(guild, settings.staffDutyReceiptChannelId)) || interaction.channel
          : interaction.channel;

        let notificationError;
        try {
          if (targetChannel?.isTextBased()) {
            await targetChannel.send({ embeds: [receipt], allowedMentions: { parse: [] } });
          }
        } catch (error) {
          notificationError = error;
          console.error('Could not post staff Off Duty receipt:', error);
        }
        const expiresAt = `<t:${Math.floor(record.expiresAt.getTime() / 1000)}:F>`;
        await interaction.editReply(notificationError
          ? `✅ Your roles were removed and will be restored ${expiresAt}, but the confirmation could not be posted.`
          : `✅ Off Duty accepted. Your roles will be restored ${expiresAt}.`);
        sendLog(guild, logEmbed('🔒 Staff Off Duty request',
          `**User:** ${member}\n**Duration:** ${duration} day(s)\n**Reason:** ${reason.slice(0, 1000)}`, 0x7b2cff));
        return;
      }

      if (interaction.customId === 'staff-duty:reset-modal') {
        if (!interaction.memberPermissions.has(PermissionFlagsBits.ManageRoles)
          && !interaction.memberPermissions.has(PermissionFlagsBits.Administrator)) {
          await interaction.reply({ content: '❌ You need Manage Roles permission to reset roles.', ...ephemeral });
          return;
        }
        const memberId = interaction.fields.getTextInputValue('member-id').trim();
        if (!/^\d{15,25}$/.test(memberId)) {
          await interaction.reply({ content: '❌ Enter a valid Discord member ID.', ...ephemeral });
          return;
        }
        await interaction.deferReply(ephemeral);
        const id = dutyRecordId(guild.id, memberId);
        if (!await dutyRecordsCol.findOne({ _id: id })) {
          await interaction.editReply('❌ No saved staff roles were found for that member.');
          return;
        }
        try {
          const restored = await restoreDutyRecord(id, true);
          if (!restored) {
            await interaction.editReply('❌ Those roles are already being restored. Please try again shortly.');
            return;
          }
          await interaction.editReply(restored.member
            ? `✅ Restored ${restored.roles.length} saved role(s) for ${restored.member}.`
            : '✅ The member is no longer in this server; the saved role record was cleared.');
          sendLog(guild, logEmbed('🔄 Staff roles reset', `**By:** ${user}\n**Member ID:** ${memberId}`, 0x57f287));
        } catch (error) {
          await interaction.editReply(`❌ ${error.message}`);
        }
        return;
      }
      return;
    }

    if (!interaction.isChatInputCommand()) return;
    const { commandName: cmd } = interaction;

    /* /ticket-panel */
    if (cmd === 'ticket-panel') {
      const channel = interaction.options.getChannel('channel');
      const openCategory = interaction.options.getChannel('open_category');
      const closedCategory = interaction.options.getChannel('closed_category');
      const staffRole = interaction.options.getRole('staff_role');
      const botMember = guild.members.me;

      if (!channel.isTextBased()) {
        await interaction.reply({ content: '❌ Choose a text channel for the ticket panel.', ...ephemeral });
        return;
      }
      if (openCategory.type !== ChannelType.GuildCategory || closedCategory.type !== ChannelType.GuildCategory) {
        await interaction.reply({ content: '❌ Choose category channels for open and closed tickets.', ...ephemeral });
        return;
      }
      if (openCategory.id === closedCategory.id) {
        await interaction.reply({ content: '❌ Choose different categories for open and closed tickets.', ...ephemeral });
        return;
      }
      if (staffRole.id === guild.id) {
        await interaction.reply({ content: '❌ Choose a staff role other than @everyone.', ...ephemeral });
        return;
      }
      if (!botMember?.permissions.has(PermissionFlagsBits.ManageChannels)) {
        await interaction.reply({ content: '❌ The bot needs the Manage Channels permission to create tickets.', ...ephemeral });
        return;
      }
      if (!openCategory.permissionsFor(botMember)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ManageChannels])) {
        await interaction.reply({ content: `❌ The bot needs View Channel and Manage Channels in **${openCategory.name}**.`, ...ephemeral });
        return;
      }
      if (!closedCategory.permissionsFor(botMember)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ManageChannels])) {
        await interaction.reply({ content: `❌ The bot needs View Channel and Manage Channels in **${closedCategory.name}**.`, ...ephemeral });
        return;
      }
      const panelPermissions = channel.permissionsFor(botMember);
      if (!panelPermissions?.has([
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.AttachFiles,
      ])) {
        await interaction.reply({ content: '❌ The bot needs View Channel, Send Messages, Embed Links and Attach Files in the panel channel.', ...ephemeral });
        return;
      }

      await interaction.deferReply(ephemeral);
      const previous = getSettings(guild.id);
      const fields = {
        ticketOpenCategoryId: openCategory.id,
        ticketClosedCategoryId: closedCategory.id,
        ticketStaffRoleId: staffRole.id,
      };
      await setSetting(guild.id, fields);
      try {
        await channel.send(createTicketPanel());
      } catch (error) {
        try {
          for (const key of Object.keys(fields)) {
            if (previous[key] === undefined) await unsetSetting(guild.id, key);
            else await setSetting(guild.id, { [key]: previous[key] });
          }
        } catch (rollbackError) {
          console.error('Could not roll back ticket panel settings:', rollbackError);
        }
        throw error;
      }
      await interaction.editReply(`✅ Ticket panel created in ${channel}.\n• Open category: **${openCategory.name}**\n• Closed category: **${closedCategory.name}**\n• Staff role: ${staffRole}`);
      sendLog(guild, logEmbed('🎟️ Ticket panel created',
        `**By:** ${user}\n**Channel:** ${channel}\n**Open Category:** ${openCategory.name}\n**Closed Category:** ${closedCategory.name}\n**Staff role:** ${staffRole}`));
    }

    /* /staff-duty-panel */
    else if (cmd === 'staff-duty-panel') {
      const channel = interaction.options.getChannel('channel');
      const receiptChannel = interaction.options.getChannel('receipt_channel');
      const customFooter = interaction.options.getString('footer')?.trim() || null;
      const roles = Array.from({ length: 10 }, (_, i) => interaction.options.getRole(`role_${i + 1}`)).filter(Boolean);
      const banner = interaction.options.getAttachment('banner');
      const botMember = guild.members.me;

      if (banner && !banner.contentType?.startsWith('image/')) {
        await interaction.reply({ content: '❌ The banner attachment must be an image.', ...ephemeral });
        return;
      }
      if (new Set(roles.map(role => role.id)).size !== roles.length) {
        await interaction.reply({ content: '❌ Select each staff role only once.', ...ephemeral });
        return;
      }
      if (!channel.isTextBased()) {
        await interaction.reply({ content: '❌ Choose a text channel for the staff duty panel.', ...ephemeral });
        return;
      }
      if (receiptChannel && !receiptChannel.isTextBased()) {
        await interaction.reply({ content: '❌ Choose a text channel for Off Duty receipts.', ...ephemeral });
        return;
      }
      if (!botMember?.permissions.has(PermissionFlagsBits.ManageRoles)) {
        await interaction.reply({ content: '❌ The bot needs the Manage Roles permission to remove and restore staff roles.', ...ephemeral });
        return;
      }
      const invalid = roles.filter(role => role.id === guild.id || role.managed || !role.editable);
      if (invalid.length) {
        await interaction.reply({ content: `❌ The bot cannot manage: ${invalid.map(role => role.name).join(', ')}. Move the bot role above them and choose assignable staff roles.`, ...ephemeral });
        return;
      }
      if (!channel.permissionsFor(botMember)?.has([
        PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.AttachFiles,
      ])) {
        await interaction.reply({ content: '❌ The bot needs permission to view the channel and send messages, embeds and attachments there.', ...ephemeral });
        return;
      }
      if (receiptChannel && !receiptChannel.permissionsFor(botMember)?.has([
        PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks,
      ])) {
        await interaction.reply({ content: `❌ The bot cannot send embeds in ${receiptChannel}.`, ...ephemeral });
        return;
      }

      await interaction.deferReply(ephemeral);
      const previous = getSettings(guild.id);
      const fields = {
        staffDutyChannelId: channel.id,
        staffDutyRoleIds: roles.map(role => role.id),
      };
      if (receiptChannel) fields.staffDutyReceiptChannelId = receiptChannel.id;

      await setSetting(guild.id, fields);
      if (!receiptChannel && previous.staffDutyReceiptChannelId !== undefined) {
        await unsetSetting(guild.id, 'staffDutyReceiptChannelId');
      }
      try {
        const panelPayload = await createDutyPanel(guild, banner || null, customFooter);
        await channel.send(panelPayload);
      } catch (error) {
        try {
          for (const key of ['staffDutyChannelId', 'staffDutyRoleIds', 'staffDutyReceiptChannelId']) {
            if (previous[key] === undefined) await unsetSetting(guild.id, key);
            else await setSetting(guild.id, { [key]: previous[key] });
          }
        } catch (rollbackError) {
          console.error('Could not roll back staff duty panel settings:', rollbackError);
        }
        throw error;
      }
      await interaction.editReply(`✅ Staff Duty panel created in ${channel}.`);
      sendLog(guild, logEmbed('🛡️ Staff Duty panel created',
        `**By:** ${user}\n**Channel:** ${channel}\n**Managed roles:** ${roles.map(role => `${role}`).join(', ')}`));
    }

    /* /dm */
    else if (cmd === 'dm') {
      const target = interaction.options.getUser('user');
      const msg = nl(interaction.options.getString('message')).trim();
      if (target.bot) {
        await interaction.reply({ content: '❌ You cannot DM a bot.', ...ephemeral });
        return;
      }
      if (!msg || msg.length > 2000) {
        await interaction.reply({ content: '❌ Message must be between 1 and 2000 characters.', ...ephemeral });
        return;
      }
      await interaction.deferReply(ephemeral);
      try {
        await target.send(msg);
        await interaction.editReply(`✅ DM sent to ${target.tag}`);
        sendLog(guild, logEmbed('📩 /dm used', `**By:** ${user}\n**To:** ${target}\n**Message:** ${msg.slice(0, 1000)}`));
      } catch {
        await interaction.editReply(`❌ Couldn't DM ${target.tag} (DMs closed or user unreachable).`);
      }
    }

    /* /dmall */
    else if (cmd === 'dmall') {
      const msg = nl(interaction.options.getString('message')).trim();
      const role = interaction.options.getRole('role');
      const asEmbed = interaction.options.getBoolean('embed') ?? false;
      const delay = interaction.options.getInteger('delay') ?? 2000;
      const maxLen = asEmbed ? 4096 : 2000;

      if (!msg || msg.length > maxLen) {
        await interaction.reply({ content: `❌ Message must be between 1 and ${maxLen} characters.`, ...ephemeral });
        return;
      }
      if (dmAllJobs.get(guild.id)?.running) {
        await interaction.reply({ content: '❌ A DM All is already running on this server.', ...ephemeral });
        return;
      }

      await interaction.deferReply(ephemeral);
      const job = { running: true, done: 0, total: 0, sent: 0, failed: 0 };
      dmAllJobs.set(guild.id, job);
      try {
        const { sent, failed, total } = await runDmAll(guild, {
          message: msg,
          role,
          asEmbed,
          delay,
          onProgress: (i, t, s2, f) => {
            Object.assign(job, { done: i, total: t, sent: s2, failed: f });
            interaction.editReply(`📨 Progress: ${i}/${t} (✅ ${s2} • ❌ ${f})`).catch(() => {});
          },
        });
        Object.assign(job, { running: false, done: total, total, sent, failed });
        await interaction.editReply(`✅ Done. Sent: **${sent}** • Failed (DMs closed): **${failed}**`).catch(() => {});
        sendLog(guild, logEmbed('📢 /dmall used',
          `**By:** ${user}\n**Target:** ${role ?? 'everyone'}\n**Sent:** ${sent} • **Failed:** ${failed}\n**Message:** ${msg.slice(0, 900)}`, 0xffa500));
      } catch (error) {
        Object.assign(job, { running: false, error: error.message });
        throw error;
      } finally {
        job.running = false;
      }
    }

    /* /embed */
    else if (cmd === 'embed') {
      const o = interaction.options;
      const channel = o.getChannel('channel') ?? interaction.channel;
      const description = nl(o.getString('description')).trim();
      const title = o.getString('title')?.trim();
      const footer = o.getString('footer')?.trim();
      if (!description || description.length > 4096) {
        await interaction.reply({ content: '❌ Description must be between 1 and 4096 characters.', ...ephemeral });
        return;
      }
      if (!channel.permissionsFor(guild.members.me)?.has([PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) {
        await interaction.reply({ content: `❌ The bot cannot send embeds in ${channel}.`, ...ephemeral });
        return;
      }

      await interaction.deferReply(ephemeral);
      const e = new EmbedBuilder().setDescription(description).setColor(parseColor(o.getString('color')));
      if (title) e.setTitle(title.slice(0, 256));
      if (footer) e.setFooter({ text: footer.slice(0, 2048) });
      if (o.getAttachment('image')) e.setImage(o.getAttachment('image').url);
      if (o.getAttachment('thumbnail')) e.setThumbnail(o.getAttachment('thumbnail').url);
      await channel.send({ embeds: [e] });
      await interaction.editReply(`✅ Embed sent in ${channel}`);
      sendLog(guild, logEmbed('🧾 /embed used', `**By:** ${user}\n**Channel:** ${channel}`));
    }

    /* /say */
    else if (cmd === 'say') {
      const channel = interaction.options.getChannel('channel') ?? interaction.channel;
      const msg = nl(interaction.options.getString('message')).trim();
      if (!msg || msg.length > 2000) {
        await interaction.reply({ content: '❌ Message must be between 1 and 2000 characters.', ...ephemeral });
        return;
      }
      if (!channel.permissionsFor(guild.members.me)?.has(PermissionFlagsBits.SendMessages)) {
        await interaction.reply({ content: `❌ The bot cannot send messages in ${channel}.`, ...ephemeral });
        return;
      }

      await interaction.deferReply(ephemeral);
      await channel.send({ content: msg, allowedMentions: { parse: [] } });
      await interaction.editReply(`✅ Sent in ${channel}`);
      sendLog(guild, logEmbed('💬 /say used', `**By:** ${user}\n**Channel:** ${channel}\n**Message:** ${msg.slice(0, 1000)}`));
    }

    /* /join */
    else if (cmd === 'join') {
      const channel = interaction.options.getChannel('channel') ?? interaction.member?.voice?.channel;
      if (!channel) return interaction.reply({ content: '❌ Pick a voice channel or join one first.', ...ephemeral });
      if (!channel.joinable) return interaction.reply({ content: '❌ I do not have permission to join that voice channel.', ...ephemeral });

      await interaction.deferReply(ephemeral);
      await setSetting(guild.id, { voiceChannelId: channel.id });
      connectVoice(guild, channel.id);
      await interaction.editReply(`🔊 Joined **${channel.name}** and will stay 24/7.`);
      sendLog(guild, logEmbed('🔊 Bot joined VC', `**By:** ${user}\n**Channel:** ${channel}`));
    }

    /* /leave */
    else if (cmd === 'leave') {
      await interaction.deferReply(ephemeral);
      await unsetSetting(guild.id, 'voiceChannelId');
      const conn = getVoiceConnection(guild.id);
      if (!conn) return interaction.editReply('❌ I\'m not in a voice channel.');
      if (conn.state.status !== VoiceConnectionStatus.Destroyed) conn.destroy();
      await interaction.editReply('👋 Left the voice channel.');
      sendLog(guild, logEmbed('👋 Bot left VC', `**By:** ${user}`));
    }

    /* /setlogs */
    else if (cmd === 'setlogs') {
      const ch = interaction.options.getChannel('channel');
      if (!ch.isTextBased()) {
        await interaction.reply({ content: '❌ Choose a text channel for logs.', ...ephemeral });
        return;
      }
      if (!ch.permissionsFor(guild.members.me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) {
        await interaction.reply({ content: `❌ The bot needs View Channel, Send Messages and Embed Links in ${ch}.`, ...ephemeral });
        return;
      }
      await interaction.deferReply(ephemeral);
      await setSetting(guild.id, { logChannelId: ch.id });
      await interaction.editReply(`✅ Logs will be sent in ${ch}`);
      sendLog(guild, logEmbed('📜 Logs enabled', `Set by ${user}`, 0x57f287));
    }
  } catch (err) {
    console.error(err);
    const msg = { content: '❌ Something went wrong.', ...ephemeral };
    if (interaction.deferred || interaction.replied) interaction.followUp(msg).catch(() => {});
    else interaction.reply(msg).catch(() => {});
  }
});

/* ---------- logs ---------- */
client.on(Events.MessageDelete, m => {
  if (!m.guild || m.author?.bot) return;
  sendLog(m.guild, logEmbed('🗑️ Message deleted',
    `**Author:** ${m.author ?? 'unknown'}\n**Channel:** ${m.channel}\n**Content:** ${(m.content || '*not cached*').slice(0, 1500)}`, 0xed4245));
});

client.on(Events.MessageUpdate, async (o, n) => {
  if (!n.guild) return;
  if (n.partial) {
    const fetched = await n.fetch().catch(() => null);
    if (!fetched) return;
    n = fetched;
  }
  if (n.author?.bot || o.content === n.content) return;
  sendLog(n.guild, logEmbed('✏️ Message edited',
    `**Author:** ${n.author ?? 'unknown'}\n**Channel:** ${n.channel}\n**Before:** ${(o.content || '*not cached*').slice(0, 700)}\n**After:** ${(n.content || '').slice(0, 700)}`, 0xfee75c));
});

client.on(Events.GuildMemberAdd, m =>
  sendLog(m.guild, logEmbed('📥 Member joined', `${m} (${m.user.tag})\nAccount created: <t:${Math.floor(m.user.createdTimestamp / 1000)}:R>`, 0x57f287)));

client.on(Events.GuildMemberRemove, m =>
  sendLog(m.guild, logEmbed('📤 Member left', `${m.user?.tag ?? 'Unknown'} (${m.id})`, 0xed4245)));

client.on(Events.VoiceStateUpdate, (o, n) => {
  if (o.channelId === n.channelId || !n.member || n.member.user.bot) return;
  const text = !o.channelId ? `${n.member} joined ${n.channel}`
    : !n.channelId ? `${n.member} left ${o.channel}`
    : `${n.member} moved ${o.channel} → ${n.channel}`;
  sendLog(n.guild, logEmbed('🎙️ Voice', text));
});

process.on('unhandledRejection', e => console.error('Unhandled:', e));

async function shutdown(signal) {
  console.log(`Received ${signal}, shutting down cleanly...`);
  for (const timer of dutyTimers.values()) clearTimeout(timer);
  dutyTimers.clear();
  try { client.destroy(); } catch {}
  try { await mongoClient?.close(); } catch {}
  process.exit(0);
}
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

require('./dashboard')({
  client, getSettings, setSetting, unsetSetting, connectVoice, getVoiceConnection,
  sendLog, logEmbed, runDmAll, parseColor, dmAllJobs,
});

connectDb()
  .then(() => client.login(TOKEN))
  .catch(e => { console.error('Startup failed:', e); process.exit(1); });
