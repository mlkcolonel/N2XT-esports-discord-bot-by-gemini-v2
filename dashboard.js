const express = require('express');
const cookieSession = require('cookie-session');
const crypto = require('crypto');
const path = require('path');
const { ChannelType, EmbedBuilder } = require('discord.js');

module.exports = function startDashboard(d) {
  const {
    client, getSettings, setSetting, unsetSetting, connectVoice,
    getVoiceConnection, sendLog, logEmbed, runDmAll, parseColor, dmAllJobs,
  } = d;
  const { CLIENT_ID, CLIENT_SECRET, DASHBOARD_URL = '', SESSION_SECRET } = process.env;
  const baseUrl = DASHBOARD_URL.trim().replace(/\/$/, '');
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '50kb' }));
  app.use(cookieSession({
    name: 'sess',
    secret: SESSION_SECRET || CLIENT_SECRET || crypto.randomBytes(32).toString('hex'),
    maxAge: 7 * 24 * 3600 * 1000,
    sameSite: 'lax',
    httpOnly: true,
    secure: /^https:\/\//i.test(baseUrl),
  }));
  const redirectUri = () => `${baseUrl}/callback`;

  app.get('/health', (req, res) => {
    res.json({ ok: true, discordReady: client.isReady() });
  });

  /* ----- Discord OAuth login ----- */
  app.get('/login', (req, res) => {
    if (!CLIENT_SECRET || !baseUrl) {
      return res.status(500).send('Set CLIENT_SECRET and DASHBOARD_URL first.');
    }
    req.session.state = crypto.randomBytes(16).toString('hex');
    res.redirect('https://discord.com/oauth2/authorize?' + new URLSearchParams({
      client_id: CLIENT_ID,
      response_type: 'code',
      scope: 'identify guilds',
      redirect_uri: redirectUri(),
      state: req.session.state,
      prompt: 'none',
    }));
  });

  app.get('/callback', async (req, res) => {
    const { code, state } = req.query;
    if (!code || !state || state !== req.session?.state) return res.redirect('/');
    try {
      const tok = await fetch('https://discord.com/api/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: CLIENT_ID,
          client_secret: CLIENT_SECRET,
          grant_type: 'authorization_code',
          code: String(code),
          redirect_uri: redirectUri(),
        }),
      }).then(r => r.json());
      if (!tok.access_token) throw new Error('No access token');
      const h = { Authorization: `Bearer ${tok.access_token}` };
      const [me, guilds] = await Promise.all([
        fetch('https://discord.com/api/users/@me', { headers: h }).then(r => r.json()),
        fetch('https://discord.com/api/users/@me/guilds', { headers: h }).then(r => r.json()),
      ]);
      if (!me?.id || !Array.isArray(guilds)) throw new Error('Invalid Discord API response');
      const usable = guilds.filter(g => client.guilds.cache.has(g.id)
        && (g.owner || (BigInt(g.permissions) & 0x28n) !== 0n)); // Admin | Manage Server
      const admins = usable
        .filter(g => g.owner || (BigInt(g.permissions) & 0x8n) !== 0n)
        .map(g => g.id);
      req.session = {
        user: { id: me.id, name: me.global_name || me.username },
        guilds: usable.map(g => g.id),
        admins,
      };
      res.redirect('/');
    } catch (e) {
      console.error('OAuth error:', e.message);
      res.redirect('/?error=1');
    }
  });

  app.get('/logout', (req, res) => {
    req.session = null;
    res.redirect('/');
  });

  /* ----- API ----- */
  const api = express.Router();
  const h = fn => (req, res) => Promise.resolve(fn(req, res)).catch(e => {
    console.error(e);
    res.status(500).json({ error: e.message || 'Error' });
  });

  api.use((req, res, next) => {
    if (!client.isReady()) return res.status(503).json({ error: 'Bot is still starting up' });
    if (!req.session?.user) return res.status(401).json({ error: 'Not logged in' });
    next();
  });

  const guard = (req, res, next) => {
    const g = client.guilds.cache.get(req.params.id);
    if (!g || !Array.isArray(req.session.guilds) || !req.session.guilds.includes(g.id)) {
      return res.status(403).json({ error: 'No access to this server' });
    }
    req.guild = g;
    req.who = req.session.user.name;
    next();
  };

  const isSnowflake = id => typeof id === 'string' && /^\d{15,25}$/.test(id);
  const chan = async (g, id, voice = false) => {
    if (!isSnowflake(id)) return null;
    const c = await g.channels.fetch(id).catch(() => null);
    return c && (voice ? c.isVoiceBased() : c.isTextBased() && !c.isVoiceBased()) ? c : null;
  };
  const need = (res, ok, msg) => (ok ? true : (res.status(400).json({ error: msg }), false));

  api.get('/me', (req, res) => res.json(req.session.user));
  api.get('/guilds', (req, res) => res.json(
    req.session.guilds
      .map(id => client.guilds.cache.get(id))
      .filter(Boolean)
      .map(g => ({ id: g.id, name: g.name })),
  ));

  api.get('/guilds/:id', guard, h(async (req, res) => {
    const g = req.guild;
    const fetchedChannels = await g.channels.fetch();
    const fetchedRoles = await g.roles.fetch();
    const s = getSettings(g.id);

    const channels = [...fetchedChannels.values()].filter(Boolean);
    const sortByPosition = (a, b) => {
      const catA = a.parent ? a.parent.rawPosition : -1;
      const catB = b.parent ? b.parent.rawPosition : -1;
      if (catA !== catB) return catA - catB;
      return (a.rawPosition ?? 0) - (b.rawPosition ?? 0);
    };

    const pickChannel = c => ({
      id: c.id,
      name: c.name,
      category: c.parent?.name || null,
    });

    const categories = channels
      .filter(c => c.type === ChannelType.GuildCategory)
      .sort((a, b) => (a.rawPosition ?? 0) - (b.rawPosition ?? 0))
      .map(c => ({ id: c.id, name: c.name }));

    const text = channels
      .filter(c => [ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(c.type))
      .sort(sortByPosition)
      .map(pickChannel);

    const voice = channels
      .filter(c => [ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(c.type))
      .sort(sortByPosition)
      .map(pickChannel);

    const roles = [...fetchedRoles.values()]
      .filter(r => r && r.id !== g.id && !r.managed)
      .sort((a, b) => b.position - a.position)
      .map(r => ({ id: r.id, name: r.name }));

    res.json({
      name: g.name,
      members: g.memberCount,
      canDmAll: req.session.admins.includes(g.id),
      categories,
      text,
      voice,
      roles,
      logChannelId: s.logChannelId || null,
      voiceChannelId: s.voiceChannelId || null,
      ticketOpenCategoryId: s.ticketOpenCategoryId || null,
      ticketClosedCategoryId: s.ticketClosedCategoryId || null,
      ticketStaffRoleId: s.ticketStaffRoleId || null,
      inVoice: !!getVoiceConnection(g.id),
    });
  }));

  api.post('/guilds/:id/logs', guard, h(async (req, res) => {
    const c = await chan(req.guild, req.body?.channelId);
    if (!need(res, c, 'Invalid channel')) return;
    await setSetting(req.guild.id, { logChannelId: c.id });
    sendLog(req.guild, logEmbed('📜 Logs enabled', `Set from the dashboard by ${req.who}`, 0x57f287));
    res.json({ ok: true });
  }));

  api.post('/guilds/:id/join', guard, h(async (req, res) => {
    const c = await chan(req.guild, req.body?.channelId, true);
    if (!need(res, c, 'Invalid voice channel')) return;
    if (!need(res, c.joinable, 'Bot lacks permission to join this voice channel')) return;
    await setSetting(req.guild.id, { voiceChannelId: c.id });
    connectVoice(req.guild, c.id);
    sendLog(req.guild, logEmbed('🔊 Bot joined VC (dashboard)', `**By:** ${req.who}\n**Channel:** ${c}`));
    res.json({ ok: true });
  }));

  api.post('/guilds/:id/leave', guard, h(async (req, res) => {
    await unsetSetting(req.guild.id, 'voiceChannelId');
    getVoiceConnection(req.guild.id)?.destroy();
    sendLog(req.guild, logEmbed('👋 Bot left VC (dashboard)', `**By:** ${req.who}`));
    res.json({ ok: true });
  }));

  api.post('/guilds/:id/say', guard, h(async (req, res) => {
    const { channelId, message } = req.body || {};
    const c = await chan(req.guild, channelId);
    if (!need(res, c, 'Invalid channel')) return;
    if (!need(res, typeof message === 'string' && message.trim() && message.length <= 2000, 'Message required (max 2000 chars)')) return;
    await c.send({ content: message, allowedMentions: { parse: [] } });
    sendLog(req.guild, logEmbed('💬 Say (dashboard)', `**By:** ${req.who}\n**Channel:** ${c}\n**Message:** ${message.slice(0, 1000)}`));
    res.json({ ok: true });
  }));

  api.post('/guilds/:id/embed', guard, h(async (req, res) => {
    const { channelId, title, description, color, footer } = req.body || {};
    const c = await chan(req.guild, channelId);
    if (!need(res, c, 'Invalid channel')) return;
    if (!need(res, typeof description === 'string' && description.trim(), 'Description required')) return;
    const e = new EmbedBuilder()
      .setDescription(description.slice(0, 4096))
      .setColor(parseColor(typeof color === 'string' ? color : null));
    if (typeof title === 'string' && title.trim()) e.setTitle(title.slice(0, 256));
    if (typeof footer === 'string' && footer.trim()) e.setFooter({ text: footer.slice(0, 2048) });
    await c.send({ embeds: [e] });
    sendLog(req.guild, logEmbed('🧾 Embed (dashboard)', `**By:** ${req.who}\n**Channel:** ${c}`));
    res.json({ ok: true });
  }));

  api.post('/guilds/:id/dm', guard, h(async (req, res) => {
    const { userId, message } = req.body || {};
    const m = isSnowflake(userId) ? await req.guild.members.fetch(userId).catch(() => null) : null;
    if (!need(res, m, 'Member not found in this server')) return;
    if (!need(res, !m.user.bot, 'Cannot DM a bot')) return;
    if (!need(res, typeof message === 'string' && message.trim() && message.length <= 2000, 'Message required (max 2000 chars)')) return;
    await m.send(message).catch(() => { throw new Error('Could not DM this member (DMs closed)'); });
    sendLog(req.guild, logEmbed('📩 DM (dashboard)', `**By:** ${req.who}\n**To:** ${m}\n**Message:** ${message.slice(0, 1000)}`));
    res.json({ ok: true });
  }));

  api.post('/guilds/:id/dmall', guard, h(async (req, res) => {
    const g = req.guild;
    const { message, roleId, embed } = req.body || {};
    const asEmbed = !!embed;
    const maxLen = asEmbed ? 4096 : 2000;
    if (!need(res, req.session.admins.includes(g.id), 'DM All needs Administrator permission')) return;
    if (!need(res, typeof message === 'string' && message.trim() && message.trim().length <= maxLen, `Message required (max ${maxLen} chars)`)) return;
    if (!need(res, !dmAllJobs.get(g.id)?.running, 'A DM All is already running')) return;

    let role = null;
    if (roleId) {
      role = isSnowflake(roleId) ? (g.roles.cache.get(roleId) || await g.roles.fetch(roleId).catch(() => null)) : null;
      if (!need(res, role, 'Invalid role')) return;
    }

    const job = { running: true, done: 0, total: 0, sent: 0, failed: 0 };
    dmAllJobs.set(g.id, job);
    runDmAll(g, {
      message: message.trim(),
      role,
      asEmbed,
      onProgress: (done, total, sent, failed) => Object.assign(job, { done, total, sent, failed }),
    })
      .then(r => {
        Object.assign(job, { running: false, done: r.total, total: r.total, sent: r.sent, failed: r.failed });
        sendLog(g, logEmbed('📢 DM All (dashboard)', `**By:** ${req.who}\n**Target:** ${role ?? 'everyone'}\n**Sent:** ${r.sent} • **Failed:** ${r.failed}`, 0xffa500));
      })
      .catch(e => Object.assign(job, { running: false, error: e.message }));
    res.json({ started: true });
  }));

  api.get('/guilds/:id/dmall', guard, (req, res) => res.json(dmAllJobs.get(req.params.id) || { running: false }));

  app.use('/api', api);
  app.use(express.static(path.join(__dirname, 'public')));
  app.listen(process.env.PORT || 3000, () => console.log('Dashboard up'));
};
