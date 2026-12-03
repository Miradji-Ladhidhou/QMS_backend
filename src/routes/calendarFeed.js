import crypto from 'node:crypto';
import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { filterViewableByCategory } from '../middleware/genericCategoryPermissions.js';
import { decrypt, encrypt } from '../services/encryption.js';
import { supabase } from '../services/supabase.js';

const router = Router();

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function newToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function escapeIcsText(value) {
  return String(value || '')
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');
}

function foldIcsLine(line) {
  const folded = [];
  let segment = '';
  let byteLength = 0;
  for (const character of line) {
    const characterBytes = Buffer.byteLength(character);
    if (byteLength + characterBytes > 75) {
      folded.push(segment);
      segment = ` ${character}`;
      byteLength = 1 + characterBytes;
    } else {
      segment += character;
      byteLength += characterBytes;
    }
  }
  folded.push(segment);
  return folded.join('\r\n');
}

function formatUtcDateTime(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function localTimeToUtc(dateString, timeString, timeZone) {
  const [year, month, day] = dateString.split('-').map(Number);
  const [hour, minute, second = 0] = timeString.split(':').map(Number);
  const target = Date.UTC(year, month - 1, day, hour, minute, second);
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  let candidate = target;
  const visited = new Set();
  for (let attempt = 0; attempt < 6; attempt += 1) {
    if (visited.has(candidate)) break;
    visited.add(candidate);
    const parts = Object.fromEntries(
      formatter.formatToParts(new Date(candidate)).map(({ type, value }) => [type, value])
    );
    const represented = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
      Number(parts.second)
    );
    const adjustment = target - represented;
    if (adjustment === 0) return new Date(candidate);
    candidate += adjustment;
  }

  // During the spring DST jump some local times do not exist. Move to the first
  // representable instant after that gap rather than emitting an invalid feed.
  const latestCandidate = Math.max(...visited);
  for (let minuteOffset = 1; minuteOffset <= 120; minuteOffset += 1) {
    const shifted = new Date(latestCandidate + minuteOffset * 60000);
    const parts = Object.fromEntries(
      formatter.formatToParts(shifted).map(({ type, value }) => [type, value])
    );
    const localMinutes = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
      Number(parts.second)
    );
    if (localMinutes >= target) return shifted;
  }
  throw new Error('Impossible de convertir cet horaire dans le fuseau du tenant.');
}

function nextDate(dateString) {
  const [year, month, day] = dateString.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10).replace(/-/g, '');
}

export function buildCalendarFeed(tasks, timeZone = 'UTC') {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//QMS SaaS//Planning//FR',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:QMS SaaS - Planning',
  ];

  for (const task of tasks) {
    const updatedAt = task.updated_at ? new Date(task.updated_at) : new Date();
    lines.push('BEGIN:VEVENT');
    lines.push(`UID:${task.id}@qms-saas`);
    lines.push(`DTSTAMP:${formatUtcDateTime(updatedAt)}`);
    lines.push(`SUMMARY:${escapeIcsText(task.title)}`);
    if (task.description) lines.push(`DESCRIPTION:${escapeIcsText(task.description)}`);

    if (task.start_time) {
      const start = localTimeToUtc(task.due_date, task.start_time, timeZone);
      const end = new Date(start.getTime() + (task.duration_minutes || 60) * 60000);
      lines.push(`DTSTART:${formatUtcDateTime(start)}`);
      lines.push(`DTEND:${formatUtcDateTime(end)}`);
    } else {
      const startDate = task.due_date.replace(/-/g, '');
      lines.push(`DTSTART;VALUE=DATE:${startDate}`);
      lines.push(`DTEND;VALUE=DATE:${nextDate(task.due_date)}`);
    }

    lines.push('STATUS:CONFIRMED');
    lines.push('TRANSP:OPAQUE');
    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');
  return `${lines.map(foldIcsLine).join('\r\n')}\r\n`;
}

router.get('/:token.ics', async (req, res) => {
  const token = String(req.params.token || '');
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
    return res.status(404).type('text/plain').send('Flux calendrier introuvable ou révoqué.');
  }

  const { data: feed, error: feedError } = await supabase
    .from('user_calendar_feeds')
    .select('user_id, tenant_id')
    .eq('token_hash', hashToken(token))
    .maybeSingle();

  if (feedError) {
    console.error('[calendarFeed] Impossible de vérifier le jeton du flux calendrier :', feedError.message);
    return res.status(503).type('text/plain').send('Flux calendrier temporairement indisponible.');
  }
  if (!feed) return res.status(404).type('text/plain').send('Flux calendrier introuvable ou révoqué.');

  const [{ data: user, error: userError }, { data: tenant, error: tenantError }] = await Promise.all([
    supabase.from('users').select('role').eq('id', feed.user_id).eq('tenant_id', feed.tenant_id).maybeSingle(),
    supabase.from('tenants').select('timezone').eq('id', feed.tenant_id).maybeSingle(),
  ]);
  if (userError || tenantError || !user || !tenant) {
    console.error('[calendarFeed] Profil ou fuseau du flux calendrier introuvable :', userError || tenantError);
    return res.status(503).type('text/plain').send('Flux calendrier temporairement indisponible.');
  }

  const { data: tasks, error: tasksError } = await supabase
    .from('tasks')
    .select('id, title, description, due_date, start_time, duration_minutes, updated_at, category_id, category:categories(id, is_restricted)')
    .eq('tenant_id', feed.tenant_id)
    .eq('status', 'todo')
    .or(`assigned_to.eq.${feed.user_id},created_by.eq.${feed.user_id}`)
    .order('due_date', { ascending: true });

  if (tasksError || !tasks) {
    console.error('[calendarFeed] Impossible de récupérer les tâches du flux :', tasksError?.message);
    return res.status(503).type('text/plain').send('Flux calendrier temporairement indisponible.');
  }

  try {
    const visibleTasks = await filterViewableByCategory({
      userId: feed.user_id,
      userRole: user.role,
      items: tasks,
    });
    const calendar = buildCalendarFeed(visibleTasks, tenant.timezone || 'UTC');
    res
      .status(200)
      .set({
        'Content-Type': 'text/calendar; charset=utf-8',
        'Content-Disposition': 'inline; filename="qms-planning.ics"',
        'Cache-Control': 'private, max-age=900',
        'X-Content-Type-Options': 'nosniff',
      })
      .send(calendar);
  } catch (error) {
    console.error('[calendarFeed] Impossible de générer le flux calendrier :', error.message);
    res.status(503).type('text/plain').send('Flux calendrier temporairement indisponible.');
  }
});

router.use(requireAuth);

router.get('/status', async (req, res) => {
  const { data, error } = await supabase
    .from('user_calendar_feeds')
    .select('user_id')
    .eq('user_id', req.user.id)
    .eq('tenant_id', req.tenantId)
    .maybeSingle();

  if (error) return res.status(500).json({ error: 'Impossible de vérifier le lien calendrier.' });
  res.json({ enabled: Boolean(data) });
});

router.post('/link', async (req, res) => {
  const { data: existing, error: lookupError } = await supabase
    .from('user_calendar_feeds')
    .select('encrypted_token')
    .eq('user_id', req.user.id)
    .eq('tenant_id', req.tenantId)
    .maybeSingle();

  if (lookupError) return res.status(500).json({ error: 'Impossible de récupérer le lien calendrier.' });
  if (existing) {
    try {
      return res.json({ token: decrypt(existing.encrypted_token) });
    } catch (error) {
      console.error('[calendarFeed] Impossible de déchiffrer le lien calendrier :', error.message);
      return res.status(500).json({ error: 'Lien calendrier illisible. Révoquez-le puis créez-en un nouveau.' });
    }
  }

  const token = newToken();
  const { error: insertError } = await supabase.from('user_calendar_feeds').insert({
    user_id: req.user.id,
    tenant_id: req.tenantId,
    token_hash: hashToken(token),
    encrypted_token: encrypt(token),
  });

  if (insertError?.code === '23505') {
    const { data: concurrent, error: concurrentError } = await supabase
      .from('user_calendar_feeds')
      .select('encrypted_token')
      .eq('user_id', req.user.id)
      .eq('tenant_id', req.tenantId)
      .single();
    if (!concurrentError && concurrent) {
      try {
        return res.json({ token: decrypt(concurrent.encrypted_token) });
      } catch (error) {
        console.error('[calendarFeed] Impossible de déchiffrer le lien calendrier concurrent :', error.message);
        return res.status(500).json({ error: 'Lien calendrier illisible. Révoquez-le puis créez-en un nouveau.' });
      }
    }
  }

  if (insertError) {
    console.error('[calendarFeed] Impossible de créer le lien calendrier :', insertError.message);
    return res.status(500).json({ error: 'Impossible de créer le lien calendrier.' });
  }
  res.status(201).json({ token });
});

router.post('/rotate', async (req, res) => {
  const token = newToken();
  const { error } = await supabase.from('user_calendar_feeds').upsert(
    {
      user_id: req.user.id,
      tenant_id: req.tenantId,
      token_hash: hashToken(token),
      encrypted_token: encrypt(token),
    },
    { onConflict: 'user_id' }
  );
  if (error) return res.status(500).json({ error: 'Impossible de renouveler le lien calendrier.' });
  res.json({ token });
});

router.delete('/link', async (req, res) => {
  const { error } = await supabase
    .from('user_calendar_feeds')
    .delete()
    .eq('user_id', req.user.id)
    .eq('tenant_id', req.tenantId);
  if (error) return res.status(500).json({ error: 'Impossible de révoquer le lien calendrier.' });
  res.status(204).send();
});

export default router;
