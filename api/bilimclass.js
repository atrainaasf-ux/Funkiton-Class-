// Experimental BilimClass connector for Funkiton Class.
// Credentials are accepted for this request only, never persisted or logged.
// Uses unofficial endpoints; responses may change without notice.
const crypto = require('node:crypto');

function json(res, status, body) {
  res.status(status);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  return res.send(JSON.stringify(body));
}

async function request(url, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(18000) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error('Upstream request failed');
    error.status = response.status;
    throw error;
  }
  return data;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return json(res, 405, { error: 'Method not allowed' });
  }

  const login = typeof req.body?.login === 'string' ? req.body.login.trim() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!login || !password || login.length > 120 || password.length > 200) {
    return json(res, 400, { error: 'Проверь логин и пароль.' });
  }

  try {
    const suppliedDeviceId = typeof req.body?.deviceId === 'string' ? req.body.deviceId : '';
    const deviceId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(suppliedDeviceId)
      ? suppliedDeviceId
      : crypto.randomUUID();
    const base = 'https://api.bilimclass.kz';
    const common = {
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      'X-Localization': 'ru',
      'X-Mathrix': deviceId,
      'Origin': 'https://www.bilimclass.kz',
      'Referer': 'https://www.bilimclass.kz/'
    };

    // Password is forwarded only to BilimClass for authentication.
    // Never log request bodies, credentials, or returned access tokens.
    // BilimClass login requires the current academic year (school year starts in September).
    const now = new Date();
    const eduYear = now.getUTCMonth() >= 8 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
    const auth = await request(base + '/api/v2/os/login', {
      method: 'POST',
      headers: common,
      body: JSON.stringify({ login, password, eduYear })
    });
    const info = auth.user_info || {};
    if (!auth.access_token || !info.school_id || !info.group?.id) {
      return json(res, 401, { error: 'BilimClass не подтвердил вход. Проверь данные аккаунта.' });
    }

    const tokenHeaders = {
      ...common,
      'Authorization': 'Bearer ' + auth.access_token,
      'x-school-id': String(info.school_id)
    };
    const eduYears = info.school?.eduYears || [];
    const activeYear = eduYears.find(x => x.isCurrent)?.eduYear || new Date().getFullYear();
    const query = new URLSearchParams({ schoolId: String(info.school_id), eduYear: String(activeYear) });

    const [weeksResult, periodsResult, yearResult] = await Promise.all([
      request(base + '/api/v4/os/clientoffice/diary/weeks?' + query, { headers: tokenHeaders }),
      request(base + '/api/v4/os/clientoffice/diary/periods?' + query, { headers: tokenHeaders }),
      request(base + '/api/v4/os/clientoffice/diary/year?' + query, { headers: tokenHeaders }).catch(() => ({ data: { rows: [] } }))
    ]);

    const weekDate = weeksResult.data?.week;
    let schedule = [];
    if (weekDate) {
      const params = new URLSearchParams({
        schoolId: String(info.school_id),
        eduYear: String(activeYear),
        date: weekDate,
        groupId: String(info.group.id)
      });
      const diary = await request(base + '/api/v4/os/clientoffice/diary?' + params, { headers: tokenHeaders });
      const days = diary.data?.days || diary.data?.schedule || [];
      // BilimClass responses may call the lesson collection "subjects" or "schedule".
      // Normalize both so the app renders homework and timetable consistently.
      schedule = Array.isArray(days) ? days.map(day => ({
        ...day,
        subjects: Array.isArray(day.subjects) ? day.subjects :
          (Array.isArray(day.schedule) ? day.schedule : [])
      })) : [];
    }

    const periods = periodsResult.data?.periods || weeksResult.data?.periods || [];
    const nowKz = new Date(Date.now() + 5 * 60 * 60 * 1000);
    const todayKz = Date.UTC(nowKz.getUTCFullYear(), nowKz.getUTCMonth(), nowKz.getUTCDate());
    const parsePeriodDate = value => {
      if (typeof value !== 'string' || !/^\d{2}\.\d{2}\.\d{4}$/.test(value)) return NaN;
      const [day, month, year] = value.split('.').map(Number);
      return Date.UTC(year, month - 1, day);
    };
    const period = periods.find(x => x.isCurrent) ||
      periods.find(x => todayKz >= parsePeriodDate(x.periodStart) && todayKz <= parsePeriodDate(x.periodEnd)) ||
      periods.filter(x => parsePeriodDate(x.periodStart) <= todayKz).slice(-1)[0] ||
      periods[periods.length - 1];
    let marks = [];
    if (period && auth.user_info.chatToken && info.studentInfo) {
      const periodNo = Number(period.period || 1);
      const subjectsParams = new URLSearchParams({
        schoolId: String(info.school_id),
        eduYear: String(activeYear),
        periodType: 'quarter',
        period: String(periodNo),
        groupId: String(info.group.id)
      });
      const subjectsData = await request(base + '/api/v4/os/clientoffice/diary/subjects?' + subjectsParams, { headers: tokenHeaders }).catch(() => ({ data: [] }));
      const subjectBySchedule = {};
      for (const subject of (subjectsData.data || [])) {
        for (const lesson of (subject.schedules || [])) {
          if (lesson.uuid) subjectBySchedule[lesson.uuid] = { subject: subject.subjectName, date: lesson.date };
        }
      }
      const from = new Date(period.periodStart.split('.').reverse().join('-') + 'T00:00:00.000Z');
      const to = new Date(period.periodEnd.split('.').reverse().join('-') + 'T23:59:59.000Z');
      const groupUuids = info.studentInfo.studentGroupUuids || (info.studentInfo.studentGroupUuid ? [info.studentInfo.studentGroupUuid] : []);
      const all = {};
      for (const groupUuid of groupUuids.slice(0, 4)) {
        const p = new URLSearchParams({
          userId: String(info.userId || ''),
          studentGroupUuid: groupUuid,
          dateFrom: from.toISOString(),
          dateTo: to.toISOString()
        });
        try {
          const journal = await request('https://journal-service.bilimclass.kz/diary/quarter?' + p, {
            headers: {
              'Accept': 'application/json',
              'Authorization': 'Bearer ' + auth.user_info.chatToken,
              'external': '1',
              'Origin': 'https://www.bilimclass.kz',
              'Referer': 'https://www.bilimclass.kz/'
            }
          });
          Object.assign(all, journal.data || {});
        } catch (_) {}
      }
      marks = Object.entries(all).map(([uuid, score]) => {
        const f = score.formattedScore || {}, sor = score.sor || {}, soch = score.soch || {};
        const meta = subjectBySchedule[uuid] || {};
        return {
          subject: meta.subject || 'Предмет',
          date: meta.date || '',
          regular_mark: f.mark ?? null,
          regular_max: f.markMax ?? null,
          sor_mark: sor.mark ?? null,
          sor_max: sor.markMax ?? null,
          soch_mark: soch.mark ?? null,
          soch_max: soch.markMax ?? null
        };
      }).filter(x => x.regular_mark != null || x.sor_mark != null || x.soch_mark != null);
    }

    const yearRows = (yearResult.data?.rows || []).map(row => ({
      subject: row.subjectName,
      quarter1: row.attestations?.quarter1 ?? null,
      quarter2: row.attestations?.quarter2 ?? null,
      quarter3: row.attestations?.quarter3 ?? null,
      quarter4: row.attestations?.quarter4 ?? null,
      year: row.yearScores?.yearScore ?? null
    }));

    const safeName = [info.surname, info.firstname, info.lastname].filter(Boolean).join(' ');
    return json(res, 200, {
      profile: {
        name: safeName || 'Ученик BilimClass',
        school: info.school?.name || '',
        group: info.group?.name || '',
        eduYear: activeYear
      },
      schedule,
      marks,
      yearGrades: yearRows,
      period: period?.period || null
    });
  } catch (error) {
    // Do not include upstream response bodies: they may contain personal data.
    console.error('BilimClass connector error:', error.status || 'network');
    if (error.name === 'TimeoutError' || error.name === 'AbortError') {
      return json(res, 504, { error: 'BilimClass отвечает слишком долго. Попробуй ещё раз.' });
    }
    if (error.status === 401 || error.status === 403) {
      return json(res, 401, { error: 'BilimClass отклонил вход. Проверь логин и пароль.' });
    }
    return json(res, 502, { error: 'Не удалось получить данные BilimClass. Возможно, API изменился или временно недоступен.' });
  }
};
