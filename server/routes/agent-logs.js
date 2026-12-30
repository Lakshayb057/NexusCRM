const express = require('express');
const router = express.Router();
const { prisma } = require('../shared/db');
const { verify, authorize } = require('../shared/authMiddleware');
const { broadcast } = require('../shared/notificationClient');
const {
  getISTDateRangeBounds,
  getISTYmd,
  getISTYearMonth,
  getISTMonthBounds,
  formatDateOnlyIST,
  formatTimeOnlyIST,
} = require('../shared/timeUtils');

function normalizePlatform(raw) {
  if (!raw) return null;
  const val = String(raw).trim().toLowerCase();
  if (val === 'app' || val === 'mobile' || val === 'android' || val === 'ios') return 'app';
  if (val === 'website' || val === 'web' || val === 'browser') return 'website';
  return null;
}

function resolveLoginPlatform(req) {
  const explicit = normalizePlatform(req.body?.platform || req.headers['x-client-platform']);
  if (explicit) return explicit;

  const ua = String(req.headers['user-agent'] || '').toLowerCase();
  const hasBrowserOrigin = Boolean(req.headers.origin || req.headers.referer || req.headers['sec-fetch-mode'] || req.headers['sec-ch-ua']);
  if (/okhttp|dalvik|cfnetwork|expo|reactnative|react-native/.test(ua) && !hasBrowserOrigin) {
    return 'app';
  }
  if (hasBrowserOrigin || /mozilla|chrome|safari|firefox|edg/.test(ua)) {
    return 'website';
  }
  return null;
}

// Initialize or resume session
router.post('/session-init', verify, async (req, res) => {
  try {
    const userId = req.user._id || req.user.id;
    const detectedPlatform = resolveLoginPlatform(req);
    
    // Find active log for today/session
    let activeLog = await prisma.agentWorkLog.findFirst({
      where: {
        userId: userId,
        logoutAt: null
      }
    });

    if (!activeLog) {
      activeLog = await prisma.agentWorkLog.create({
        data: {
          userId: userId,
          loginAt: new Date(),
          lastActiveAt: new Date(),
          ...(detectedPlatform ? { platform: detectedPlatform } : {}),
        }
      });
      console.log(`🔑 Started new work session for user: ${userId} (${detectedPlatform || 'unknown'})`);
    } else {
      // Update activity timestamp (and fill/refresh platform if detected)
      activeLog = await prisma.agentWorkLog.update({
        where: { id: activeLog.id },
        data: {
          lastActiveAt: new Date(),
          ...(detectedPlatform && activeLog.platform !== detectedPlatform ? { platform: detectedPlatform } : {}),
        }
      });
    }

    res.json(activeLog);
  } catch (err) {
    console.error('❌ [Session Init Error]:', err);
    res.status(500).json({ error: 'Failed to initialize session' });
  }
});

// Inactivity ping (updates last active timestamp)
router.post('/ping', verify, async (req, res) => {
  try {
    const userId = req.user._id || req.user.id;
    const activeLog = await prisma.agentWorkLog.findFirst({
      where: {
        userId: userId,
        logoutAt: null
      }
    });

    if (activeLog) {
      await prisma.agentWorkLog.update({
        where: { id: activeLog.id },
        data: { lastActiveAt: new Date() }
      });
      return res.json({ success: true });
    }

    res.status(404).json({ error: 'No active session found' });
  } catch (err) {
    console.error('❌ [Ping Error]:', err);
    res.status(500).json({ error: 'Failed to record activity' });
  }
});

// Start break
router.post('/start-break', verify, async (req, res) => {
  try {
    const userId = req.user._id || req.user.id;
    const { breakType } = req.body;

    if (!['lunch', 'bio', 'tea'].includes(breakType)) {
      return res.status(400).json({ error: 'Invalid break type' });
    }

    const activeLog = await prisma.agentWorkLog.findFirst({
      where: {
        userId: userId,
        logoutAt: null
      }
    });

    if (!activeLog) {
      return res.status(400).json({ error: 'No active session. Please log in again.' });
    }

    if (activeLog.activeBreakType) {
      return res.status(400).json({ error: 'Already on an active break' });
    }

    const updated = await prisma.agentWorkLog.update({
      where: { id: activeLog.id },
      data: {
        activeBreakType: breakType,
        activeBreakStart: new Date(),
        lastActiveAt: new Date()
      }
    });

    console.log(`☕ Agent ${userId} started ${breakType} break.`);
    broadcast('agent_status_changed', { userId, action: 'start-break', activeBreakType: breakType });
    res.json(updated);
  } catch (err) {
    console.error('❌ [Start Break Error]:', err);
    res.status(500).json({ error: 'Failed to start break' });
  }
});

// End break
router.post('/end-break', verify, async (req, res) => {
  try {
    const userId = req.user._id || req.user.id;
    const activeLog = await prisma.agentWorkLog.findFirst({
      where: {
        userId: userId,
        logoutAt: null
      }
    });

    if (!activeLog || !activeLog.activeBreakType || !activeLog.activeBreakStart) {
      return res.status(400).json({ error: 'No active break to end' });
    }

    const breakStart = new Date(activeLog.activeBreakStart);
    const breakEnd = new Date();
    const durationSeconds = Math.max(0, Math.floor((breakEnd - breakStart) / 1000));

    const updateData = {
      activeBreakType: null,
      activeBreakStart: null,
      lastActiveAt: new Date()
    };

    if (activeLog.activeBreakType === 'lunch') {
      updateData.lunchDuration = activeLog.lunchDuration + durationSeconds;
    } else if (activeLog.activeBreakType === 'bio') {
      updateData.bioDuration = activeLog.bioDuration + durationSeconds;
    } else if (activeLog.activeBreakType === 'tea') {
      updateData.teaDuration = activeLog.teaDuration + durationSeconds;
    }

    const updated = await prisma.agentWorkLog.update({
      where: { id: activeLog.id },
      data: updateData
    });

    console.log(`✅ Agent ${userId} ended break. Duration: ${durationSeconds}s`);
    broadcast('agent_status_changed', { userId, action: 'end-break', durationSeconds });
    res.json(updated);
  } catch (err) {
    console.error('❌ [End Break Error]:', err);
    res.status(500).json({ error: 'Failed to end break' });
  }
});

// Logout session
router.post('/logout', verify, async (req, res) => {
  try {
    const userId = req.user._id || req.user.id;
    const activeLog = await prisma.agentWorkLog.findFirst({
      where: {
        userId: userId,
        logoutAt: null
      }
    });

    if (activeLog) {
      const logoutAt = new Date();
      const loginAt = new Date(activeLog.loginAt);
      
      let lunchDuration = activeLog.lunchDuration;
      let bioDuration = activeLog.bioDuration;
      let teaDuration = activeLog.teaDuration;

      // Handle closing an active break on logout
      if (activeLog.activeBreakType && activeLog.activeBreakStart) {
        const breakStart = new Date(activeLog.activeBreakStart);
        const durationSeconds = Math.max(0, Math.floor((logoutAt - breakStart) / 1000));
        if (activeLog.activeBreakType === 'lunch') lunchDuration += durationSeconds;
        if (activeLog.activeBreakType === 'bio') bioDuration += durationSeconds;
        if (activeLog.activeBreakType === 'tea') teaDuration += durationSeconds;
      }

      const totalSessionTime = Math.max(0, Math.floor((logoutAt - loginAt) / 1000));
      const totalBreaks = lunchDuration + bioDuration + teaDuration;
      const totalWorkTime = Math.max(0, totalSessionTime - totalBreaks);

      await prisma.agentWorkLog.update({
        where: { id: activeLog.id },
        data: {
          logoutAt,
          lunchDuration,
          bioDuration,
          teaDuration,
          activeBreakType: null,
          activeBreakStart: null,
          totalWorkTime
        }
      });
      console.log(`🔒 Closed work session for user: ${userId}. Work time: ${totalWorkTime}s`);
    }

    broadcast('agent_status_changed', { userId, action: 'logout' });
    res.json({ success: true });
  } catch (err) {
    console.error('❌ [Logout Log Error]:', err);
    res.status(500).json({ error: 'Failed to log logout session' });
  }
});

// Fetch all logs (Superadmin, Admin, or TL scoped)
router.get('/admin-logs', verify, authorize(['admin', 'superadmin', 'tl']), async (req, res) => {
  try {
    const { agentId, adminId, startDate, endDate, platform } = req.query;
    let whereClause = {};

    if (req.user.role === 'superadmin') {
      const normalizedPlat = normalizePlatform(platform);
      if (normalizedPlat) {
        whereClause.platform = normalizedPlat;
      }
    }

    if (req.user.role === 'admin') {
      whereClause.user = {
        adminId: req.user._id || req.user.id,
        role: 'agent'
      };
    } else if (req.user.role === 'tl') {
      whereClause.user = {
        tlId: req.user._id || req.user.id,
        ...(req.user.adminId ? { adminId: req.user.adminId } : {}),
        role: 'agent'
      };
    } else if (req.user.role === 'superadmin') {
      whereClause.user = {
        role: 'agent',
        ...(adminId && adminId !== 'all' ? { adminId } : {}),
      };
    }

    if (agentId) {
      whereClause.userId = agentId;
    }

    if (startDate || endDate) {
      const { start, end } = getISTDateRangeBounds(startDate, endDate);
      whereClause.loginAt = {};
      if (start) {
        whereClause.loginAt.gte = start;
      }
      if (end) {
        whereClause.loginAt.lte = end;
      }
    } else {
      // Keep Agent Logs Sheet scoped to the current IST month by default
      const currentMonthBounds = getISTMonthBounds(getISTYearMonth());
      if (currentMonthBounds) {
        whereClause.loginAt = { gte: currentMonthBounds.start };
      }
    }

    const logs = await prisma.agentWorkLog.findMany({
      where: whereClause,
      include: {
        user: {
          select: {
            id: true,
            username: true,
            name: true,
            role: true,
            tlId: true,
            adminId: true
          }
        }
      },
      orderBy: {
        loginAt: 'desc'
      },
      take: 1000
    });

    // Fetch TL names
    const tlIds = [...new Set(logs.map(log => log.user.tlId).filter(Boolean))];
    const tlsMap = {};
    if (tlIds.length > 0) {
      const tls = await prisma.user.findMany({
        where: { id: { in: tlIds } },
        select: { id: true, name: true }
      });
      tls.forEach(tl => {
        tlsMap[tl.id] = tl.name;
      });
    }

    const result = logs.map(log => ({
      id: log.id,
      userId: log.userId,
      agentName: log.user.name || log.user.username,
      agentEmail: log.user.username,
      tlName: log.user.tlId ? (tlsMap[log.user.tlId] || 'Unknown') : 'None',
      loginAt: log.loginAt,
      logoutAt: log.logoutAt,
      lastActiveAt: log.lastActiveAt,
      lunchDuration: log.lunchDuration,
      bioDuration: log.bioDuration,
      teaDuration: log.teaDuration,
      activeBreakType: log.activeBreakType,
      activeBreakStart: log.activeBreakStart,
      totalWorkTime: log.totalWorkTime,
      ...(req.user.role === 'superadmin' ? { platform: log.platform || null } : {}),
    }));

    res.json(result);
  } catch (err) {
    console.error('❌ [Fetch Admin Logs Error]:', err);
    res.status(500).json({ error: 'Failed to fetch agent logs' });
  }
});

function csvEscape(value) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function formatDurationHuman(seconds) {
  const s = Math.max(0, Number(seconds) || 0);
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const parts = [];
  if (hrs > 0) parts.push(`${hrs}h`);
  if (mins > 0 || hrs > 0) parts.push(`${mins}m`);
  parts.push(`${secs}s`);
  return parts.join(' ');
}

function buildScopedAgentUserWhere(reqUser, adminIdParam) {
  const callerId = reqUser._id || reqUser.id;
  if (reqUser.role === 'admin') {
    return { role: 'agent', adminId: callerId };
  }
  if (reqUser.role === 'tl') {
    return {
      role: 'agent',
      tlId: callerId,
      ...(reqUser.adminId ? { adminId: reqUser.adminId } : {}),
    };
  }
  return {
    role: 'agent',
    ...(adminIdParam && adminIdParam !== 'all' ? { adminId: adminIdParam } : {}),
  };
}

// Check if there are past-month AgentWorkLog records waiting to be downloaded & cleared
router.get('/pending-archive', verify, authorize(['admin', 'superadmin']), async (req, res) => {
  try {
    const currentMonth = getISTYearMonth();
    const currentBounds = getISTMonthBounds(currentMonth);
    const callerId = req.user._id || req.user.id;
    const adminIdParam = req.query.adminId;

    const params = [currentBounds.start];
    let scopeSql = `u.role = 'agent'`;
    if (req.user.role === 'admin') {
      params.push(callerId);
      scopeSql += ` AND u.admin_id = $${params.length}`;
    } else if (req.user.role === 'superadmin' && adminIdParam && adminIdParam !== 'all') {
      params.push(adminIdParam);
      scopeSql += ` AND u.admin_id = $${params.length}`;
    }

    const rows = await prisma.$queryRawUnsafe(
      `SELECT
         to_char(awl.login_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM') AS "month",
         COUNT(*)::int AS "logCount",
         COUNT(DISTINCT awl.user_id)::int AS "agentCount"
       FROM agent_work_logs awl
       INNER JOIN users u ON u._id = awl.user_id
       WHERE awl.login_at < $1 AND ${scopeSql}
       GROUP BY 1
       ORDER BY 1 ASC`,
      ...params
    );

    const months = (rows || [])
      .filter((r) => r.month && r.month < currentMonth)
      .map((r) => {
        const bounds = getISTMonthBounds(r.month);
        return {
          month: r.month,
          label: bounds ? bounds.label : r.month,
          startDate: bounds ? getISTYmd(bounds.start) : null,
          endDate: bounds ? getISTYmd(bounds.end) : null,
          logCount: Number(r.logCount) || 0,
          agentCount: Number(r.agentCount) || 0,
        };
      });

    res.json({
      hasPending: months.length > 0,
      currentMonth,
      months,
    });
  } catch (err) {
    console.error('❌ [Pending Archive Check Error]:', err);
    res.status(500).json({ error: 'Failed to check pending monthly agent logs' });
  }
});

// Download comprehensive monthly CSV report for agents (login details, daily calls, monthly leads, breaks)
router.get('/monthly-report', verify, authorize(['admin', 'superadmin', 'tl']), async (req, res) => {
  try {
    const requestedMonth = (req.query.month || getISTYearMonth()).trim();
    const bounds = getISTMonthBounds(requestedMonth);
    if (!bounds) {
      return res.status(400).json({ error: 'Invalid month format. Expected YYYY-MM.' });
    }

    const { adminId } = req.query;
    const scopedUserWhere = buildScopedAgentUserWhere(req.user, adminId);

    const logs = await prisma.agentWorkLog.findMany({
      where: {
        loginAt: { gte: bounds.start, lte: bounds.end },
        user: scopedUserWhere,
      },
      include: {
        user: {
          select: {
            id: true,
            username: true,
            email: true,
            name: true,
            tlId: true,
            adminId: true,
          },
        },
      },
      orderBy: [{ userId: 'asc' }, { loginAt: 'asc' }],
    });

    // Also load all scoped agents so we can include agents who made calls/leads in that month
    const scopedAgents = await prisma.user.findMany({
      where: scopedUserWhere,
      select: {
        id: true,
        username: true,
        email: true,
        name: true,
        tlId: true,
        adminId: true,
      },
    });
    const agentById = new Map(scopedAgents.map((a) => [a.id, a]));
    for (const log of logs) {
      if (log.user && !agentById.has(log.user.id)) {
        agentById.set(log.user.id, log.user);
      }
    }
    const allAgentIds = Array.from(agentById.keys());

    // Resolve TL & Company/Admin names
    const managerIds = [
      ...new Set(
        Array.from(agentById.values())
          .flatMap((u) => [u.tlId, u.adminId])
          .filter(Boolean)
      ),
    ];
    const managers = managerIds.length > 0
      ? await prisma.user.findMany({
          where: { id: { in: managerIds } },
          select: { id: true, name: true, username: true },
        })
      : [];
    const managerMap = Object.fromEntries(managers.map((m) => [m.id, m.name || m.username]));

    // Daily & Monthly Call Counts from call_logs
    const dailyCallMap = new Map(); // `${agentId}::${ymd}` -> count
    const monthlyCallMap = new Map(); // agentId -> count
    if (allAgentIds.length > 0) {
      const callRows = await prisma.$queryRawUnsafe(
        `SELECT
           agent_id AS "agentId",
           to_char(called_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS "ymd",
           COUNT(*)::int AS "calls"
         FROM call_logs
         WHERE agent_id = ANY($1::text[])
           AND called_at >= $2
           AND called_at <= $3
         GROUP BY 1, 2`,
        allAgentIds,
        bounds.start,
        bounds.end
      );
      for (const r of callRows || []) {
        dailyCallMap.set(`${r.agentId}::${r.ymd}`, Number(r.calls) || 0);
        monthlyCallMap.set(r.agentId, (monthlyCallMap.get(r.agentId) || 0) + (Number(r.calls) || 0));
      }
    }

    // Daily & Monthly Leads Counts & Lead Value from contacts (+ latest leads override)
    const dailyLeadMap = new Map(); // `${agentId}::${ymd}` -> { total, converted, amount }
    const monthlyLeadMap = new Map(); // agentId -> { total, converted, amount }
    if (allAgentIds.length > 0) {
      const leadRows = await prisma.$queryRawUnsafe(
        `SELECT
           c.assigned_to AS "agentId",
           to_char(COALESCE(c.conversion_date, c.disposed_at, c.created_at) AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS "ymd",
           COUNT(*)::int AS "totalLeads",
           COUNT(CASE WHEN COALESCE(l.status, c.status) = 'Converted' THEN 1 END)::int AS "convertedLeads",
           COALESCE(SUM(CASE WHEN COALESCE(l.status, c.status) = 'Converted' THEN COALESCE(c.charity_amount, l.charity_amount, l.lead_amount, c.lead_amount, 0) ELSE 0 END), 0)::float AS "leadAmount"
         FROM contacts c
         LEFT JOIN LATERAL (
           SELECT status, lead_amount, charity_amount
           FROM leads l
           WHERE l.contact_id = c._id
           ORDER BY COALESCE(l.last_modified, l.created_at) DESC NULLS LAST
           LIMIT 1
         ) l ON true
         WHERE c.is_deleted = false
           AND c.disposition = 'Lead'
           AND c.assigned_to = ANY($1::text[])
           AND COALESCE(c.conversion_date, c.disposed_at, c.created_at) >= $2
           AND COALESCE(c.conversion_date, c.disposed_at, c.created_at) <= $3
         GROUP BY 1, 2`,
        allAgentIds,
        bounds.start,
        bounds.end
      );
      for (const r of leadRows || []) {
        const total = Number(r.totalLeads) || 0;
        const converted = Number(r.convertedLeads) || 0;
        const amount = Number(r.leadAmount) || 0;
        dailyLeadMap.set(`${r.agentId}::${r.ymd}`, { total, converted, amount });
        const prev = monthlyLeadMap.get(r.agentId) || { total: 0, converted: 0, amount: 0 };
        monthlyLeadMap.set(r.agentId, {
          total: prev.total + total,
          converted: prev.converted + converted,
          amount: prev.amount + amount,
        });
      }
    }

    const lines = [];
    lines.push([
      `Nexus CRM - Agent Logs & Performance Monthly Report (${bounds.label})`,
      `Period: ${getISTYmd(bounds.start)} to ${getISTYmd(bounds.end)}`,
      `Generated At (IST): ${formatDateOnlyIST(new Date())} ${formatTimeOnlyIST(new Date())}`,
    ].map(csvEscape).join(','));
    lines.push('');

    // Section 1: Detailed Sign-In / Sign-Out Sessions
    lines.push([
      'Agent Name',
      'Username / Email',
      'Team Leader',
      'Company',
      'Date (IST)',
      'Platform',
      'Sign In (IST)',
      'Sign Out (IST)',
      'Session Status',
      'Gross Login',
      'Lunch Break',
      'Bio Break',
      'Tea Break',
      'Net Work Time',
      'Day Call Count',
      'Day Leads Count',
      'Day Converted Leads',
      'Day Lead Value (INR)',
      'Monthly Total Calls',
      'Monthly Total Leads',
      'Monthly Converted Leads',
      'Monthly Lead Value (INR)',
    ].map(csvEscape).join(','));

    const agentSessionSummary = new Map(); // agentId -> { sessions, grossSec, breakSec, netSec }

    for (const log of logs) {
      const u = log.user;
      const ymd = getISTYmd(log.loginAt);
      const loginMs = new Date(log.loginAt).getTime();
      const logoutMs = log.logoutAt ? new Date(log.logoutAt).getTime() : Date.now();
      const grossSec = Math.max(0, Math.floor((logoutMs - loginMs) / 1000));
      const breakSec = (log.lunchDuration || 0) + (log.bioDuration || 0) + (log.teaDuration || 0);
      const netSec = log.logoutAt ? Math.max(0, log.totalWorkTime || 0) : Math.max(0, grossSec - breakSec);

      const prevSum = agentSessionSummary.get(u.id) || { sessions: 0, grossSec: 0, breakSec: 0, netSec: 0 };
      agentSessionSummary.set(u.id, {
        sessions: prevSum.sessions + 1,
        grossSec: prevSum.grossSec + grossSec,
        breakSec: prevSum.breakSec + breakSec,
        netSec: prevSum.netSec + netSec,
      });

      const dayCalls = dailyCallMap.get(`${u.id}::${ymd}`) || 0;
      const dayLead = dailyLeadMap.get(`${u.id}::${ymd}`) || { total: 0, converted: 0, amount: 0 };
      const monthCalls = monthlyCallMap.get(u.id) || 0;
      const monthLead = monthlyLeadMap.get(u.id) || { total: 0, converted: 0, amount: 0 };

      const statusText = log.logoutAt
        ? 'Logged Out'
        : log.activeBreakType
        ? `On ${log.activeBreakType} Break`
        : 'Active';

      lines.push([
        u.name || u.username,
        u.email || u.username,
        u.tlId ? (managerMap[u.tlId] || 'Unknown') : 'None',
        u.adminId ? (managerMap[u.adminId] || 'Company') : 'N/A',
        formatDateOnlyIST(log.loginAt),
        log.platform || 'unknown',
        formatTimeOnlyIST(log.loginAt),
        log.logoutAt ? formatTimeOnlyIST(log.logoutAt) : 'Active',
        statusText,
        formatDurationHuman(grossSec),
        formatDurationHuman(log.lunchDuration || 0),
        formatDurationHuman(log.bioDuration || 0),
        formatDurationHuman(log.teaDuration || 0),
        formatDurationHuman(netSec),
        dayCalls,
        dayLead.total,
        dayLead.converted,
        Math.round(dayLead.amount * 100) / 100,
        monthCalls,
        monthLead.total,
        monthLead.converted,
        Math.round(monthLead.amount * 100) / 100,
      ].map(csvEscape).join(','));
    }

    // Section 2: Monthly Agent Summary
    lines.push('');
    lines.push(csvEscape(`MONTHLY AGENT SUMMARY (${bounds.label})`));
    lines.push([
      'Agent Name',
      'Username / Email',
      'Team Leader',
      'Company',
      'Total Sign-In Sessions',
      'Total Gross Login',
      'Total Break Time',
      'Total Net Work Time',
      'Monthly Total Calls',
      'Monthly Total Leads',
      'Monthly Converted Leads',
      'Monthly Lead Value (INR)',
    ].map(csvEscape).join(','));

    const summaryAgents = Array.from(agentById.values())
      .filter((u) => agentSessionSummary.has(u.id) || monthlyCallMap.has(u.id) || monthlyLeadMap.has(u.id))
      .sort((a, b) => (a.name || a.username || '').localeCompare(b.name || b.username || ''));

    for (const u of summaryAgents) {
      const sess = agentSessionSummary.get(u.id) || { sessions: 0, grossSec: 0, breakSec: 0, netSec: 0 };
      const monthCalls = monthlyCallMap.get(u.id) || 0;
      const monthLead = monthlyLeadMap.get(u.id) || { total: 0, converted: 0, amount: 0 };

      lines.push([
        u.name || u.username,
        u.email || u.username,
        u.tlId ? (managerMap[u.tlId] || 'Unknown') : 'None',
        u.adminId ? (managerMap[u.adminId] || 'Company') : 'N/A',
        sess.sessions,
        formatDurationHuman(sess.grossSec),
        formatDurationHuman(sess.breakSec),
        formatDurationHuman(sess.netSec),
        monthCalls,
        monthLead.total,
        monthLead.converted,
        Math.round(monthLead.amount * 100) / 100,
      ].map(csvEscape).join(','));
    }

    const csvContent = '\uFEFF' + lines.join('\r\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="agent-logs-report-${bounds.yearMonth}.csv"`);
    res.send(csvContent);
  } catch (err) {
    console.error('❌ [Monthly Agent Report Error]:', err);
    res.status(500).json({ error: 'Failed to generate monthly agent report' });
  }
});

// Delete ONLY sign-in/sign-out records (agent_work_logs) for a completed past month
router.delete('/archive-month', verify, authorize(['admin', 'superadmin']), async (req, res) => {
  try {
    const requestedMonth = (req.query.month || req.body?.month || '').trim();
    const bounds = getISTMonthBounds(requestedMonth);
    if (!bounds) {
      return res.status(400).json({ error: 'Invalid month format. Expected YYYY-MM.' });
    }

    const currentMonth = getISTYearMonth();
    if (bounds.yearMonth >= currentMonth) {
      return res.status(400).json({ error: 'Cannot delete logs for the current or future month. Only completed past months can be archived.' });
    }

    const adminIdParam = req.query.adminId || req.body?.adminId;
    const scopedUserWhere = buildScopedAgentUserWhere(req.user, adminIdParam);

    // Strictly delete ONLY AgentWorkLog (sign-in / sign-out) records for the past month.
    // Contacts, leads, appointments, callbacks, and call_logs are untouched.
    const deleteResult = await prisma.agentWorkLog.deleteMany({
      where: {
        loginAt: { gte: bounds.start, lte: bounds.end },
        user: scopedUserWhere,
      },
    });

    console.log(`🗑️ Archived/deleted ${deleteResult.count} agent_work_logs for ${bounds.yearMonth} by ${req.user.username}`);
    broadcast('agent_logs_archived', { month: bounds.yearMonth, deletedCount: deleteResult.count });

    res.json({
      success: true,
      month: bounds.yearMonth,
      label: bounds.label,
      deletedCount: deleteResult.count,
    });
  } catch (err) {
    console.error('❌ [Archive Month Logs Error]:', err);
    res.status(500).json({ error: 'Failed to delete past month agent logs' });
  }
});

module.exports = router;
