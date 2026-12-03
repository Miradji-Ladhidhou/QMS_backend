import { beforeAll, afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../app.js';
import { createTenant } from '../test-utils/tenant.js';
import { buildCalendarFeed } from './calendarFeed.js';

let tenant;

beforeAll(() => {
  process.env.ENCRYPTION_KEY ||= Buffer.alloc(32, 7).toString('base64');
});

afterEach(async () => {
  if (tenant) {
    await tenant.cleanup();
    tenant = undefined;
  }
});

describe('Calendar feed — abonnement ICS', () => {
  it('n’expose que les tâches de l’utilisateur et sépare les créneaux des journées entières', async () => {
    tenant = await createTenant({ extraUsers: [{ role: 'member' }, { role: 'member' }] });
    const [member, otherMember] = tenant.users;

    const scheduled = await request(app)
      .post('/api/tasks')
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({
        title: 'Audit fournisseur',
        description: 'Préparer le dossier',
        due_date: '2026-12-10',
        start_time: '09:30',
        duration_minutes: 45,
        assigned_to: member.id,
      });
    expect(scheduled.status).toBe(201);

    await request(app)
      .post('/api/tasks')
      .set('Authorization', `Bearer ${member.token}`)
      .send({ title: 'Journée qualité', due_date: '2026-12-11' })
      .expect(201);

    await request(app)
      .post('/api/tasks')
      .set('Authorization', `Bearer ${otherMember.token}`)
      .send({ title: 'Tâche privée autre membre', due_date: '2026-12-12' })
      .expect(201);

    const link = await request(app)
      .post('/api/calendar-feed/link')
      .set('Authorization', `Bearer ${member.token}`)
      .expect(201);
    expect(link.body.token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const feed = await request(app).get(`/api/calendar-feed/${link.body.token}.ics`).expect(200);
    expect(feed.headers['content-type']).toContain('text/calendar');
    expect(feed.text).toContain(`UID:${scheduled.body.id}@qms-saas`);
    expect(feed.text).toContain('DTSTART:20261210T093000Z');
    expect(feed.text).toContain('DTEND:20261210T101500Z');
    expect(feed.text).toContain('DTSTART;VALUE=DATE:20261211');
    expect(feed.text).not.toContain('Tâche privée autre membre');
  });

  it('conserve le lien, permet sa rotation et le révoque', async () => {
    tenant = await createTenant();
    const headers = { Authorization: `Bearer ${tenant.admin.token}` };
    const first = await request(app).post('/api/calendar-feed/link').set(headers).expect(201);
    const same = await request(app).post('/api/calendar-feed/link').set(headers).expect(200);
    expect(same.body.token).toBe(first.body.token);

    const rotated = await request(app).post('/api/calendar-feed/rotate').set(headers).expect(200);
    expect(rotated.body.token).not.toBe(first.body.token);
    await request(app).get(`/api/calendar-feed/${first.body.token}.ics`).expect(404);
    await request(app).get(`/api/calendar-feed/${rotated.body.token}.ics`).expect(200);

    await request(app).delete('/api/calendar-feed/link').set(headers).expect(204);
    await request(app).get(`/api/calendar-feed/${rotated.body.token}.ics`).expect(404);
  });

  it('convertit les heures du fuseau tenant en UTC et protège les lignes ICS longues', () => {
    const feed = buildCalendarFeed(
      [
        {
          id: 'long-event',
          title: `${'Réunion qualité '.repeat(8)}, équipe`,
          due_date: '2026-12-10',
          start_time: '09:00:00',
          duration_minutes: 60,
        },
      ],
      'Indian/Reunion'
    );

    expect(feed).toContain('DTSTART:20261210T050000Z');
    expect(feed).toContain('SUMMARY:');
    expect(feed).toContain('\\,');
    expect(feed.split('\r\n').every((line) => Buffer.byteLength(line) <= 75)).toBe(true);
  });

  it('permet de configurer le délai personnel de rappel des tâches', async () => {
    tenant = await createTenant();
    const headers = { Authorization: `Bearer ${tenant.admin.token}` };

    const defaults = await request(app).get('/api/users/me/notification-preferences').set(headers).expect(200);
    expect(defaults.body.task_reminder_days).toBe(3);

    const updated = await request(app)
      .patch('/api/users/me/notification-preferences')
      .set(headers)
      .send({ task_reminder_days: 14 })
      .expect(200);
    expect(updated.body.task_reminder_days).toBe(14);

    await request(app)
      .patch('/api/users/me/notification-preferences')
      .set(headers)
      .send({ task_reminder_days: 5 })
      .expect(400);
  });
});
