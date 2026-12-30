const { prisma } = require('./db');

const ADMIN_CONFIG_CACHE_TTL_MS = 60 * 1000;
const adminFeatureConfigCache = new Map(); // adminId -> { config, expiresAt }

function invalidateAdminConfigCache(adminId) {
  if (adminId) {
    adminFeatureConfigCache.delete(String(adminId));
  }
}

function clearAdminConfigCache() {
  adminFeatureConfigCache.clear();
}

const ALL_MODULE_KEYS = [
  'userManagement',
  'dataImport',
  'allContacts',
  'allContactsCallDispose',
  'leadTracking',
  'appointments',
  'callbacks',
  'hungUpCalls',
  'reports',
  'reportsDownload',
  'agentLogs',
  'whatsappTemplates',
  'whatsappMessaging',
  'agentWorkflow',
  'gmailSending',
];

const DEFAULT_MODULES = {
  userManagement: true,
  dataImport: true,
  allContacts: true,
  allContactsCallDispose: true,
  leadTracking: true,
  appointments: true,
  callbacks: true,
  hungUpCalls: true,
  reports: true,
  reportsDownload: true,
  agentLogs: true,
  whatsappTemplates: true,
  whatsappMessaging: true,
  agentWorkflow: true,
  gmailSending: false,
};

const PARTIAL_MODULES = {
  userManagement: false,
  dataImport: false,
  allContacts: true,
  allContactsCallDispose: true,
  leadTracking: true,
  appointments: true,
  callbacks: true,
  hungUpCalls: false,
  reports: true,
  reportsDownload: false,
  agentLogs: false,
  whatsappTemplates: false,
  whatsappMessaging: true,
  agentWorkflow: true,
  gmailSending: false,
};

const VALID_POLICIES = new Set(['default', 'delete_on_call_or_workflow', 'retain_after_complete']);

const DEFAULT_ADMIN_FEATURE_CONFIG = {
  accessMode: 'full',
  modules: { ...DEFAULT_MODULES },
  behavior: {
    callbackPolicy: 'default', // 'default' | 'delete_on_call_or_workflow' | 'retain_after_complete'
    appointmentPolicy: 'default', // 'default' | 'delete_on_call_or_workflow' | 'retain_after_complete'
  },
};

function cloneDefaults() {
  return {
    accessMode: 'full',
    modules: { ...DEFAULT_MODULES },
    behavior: { ...DEFAULT_ADMIN_FEATURE_CONFIG.behavior },
  };
}

function normalizeFeatureConfig(raw) {
  if (!raw || typeof raw !== 'object') {
    return cloneDefaults();
  }

  const accessMode = ['full', 'partial', 'custom'].includes(raw.accessMode) ? raw.accessMode : 'full';
  const baseModules = accessMode === 'partial' ? PARTIAL_MODULES : DEFAULT_MODULES;
  const incomingModules = raw.modules && typeof raw.modules === 'object' ? raw.modules : {};

  const modules = {};
  for (const key of ALL_MODULE_KEYS) {
    if (incomingModules[key] !== undefined) {
      modules[key] = Boolean(incomingModules[key]);
    } else {
      modules[key] = Boolean(baseModules[key]);
    }
  }

  const incomingBehavior = raw.behavior && typeof raw.behavior === 'object' ? raw.behavior : {};
  const callbackPolicy = VALID_POLICIES.has(incomingBehavior.callbackPolicy)
    ? incomingBehavior.callbackPolicy
    : 'default';
  const appointmentPolicy = VALID_POLICIES.has(incomingBehavior.appointmentPolicy)
    ? incomingBehavior.appointmentPolicy
    : 'default';

  return {
    accessMode,
    modules,
    behavior: {
      callbackPolicy,
      appointmentPolicy,
    },
  };
}

async function resolveAdminFeatureConfigByAdminId(adminId) {
  if (!adminId) return cloneDefaults();
  const key = String(adminId);
  const cached = adminFeatureConfigCache.get(key);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.config;
  }
  try {
    const admin = await prisma.user.findUnique({
      where: { id: adminId },
      select: { featureConfig: true },
    });
    const config = normalizeFeatureConfig(admin?.featureConfig);
    adminFeatureConfigCache.set(key, {
      config,
      expiresAt: Date.now() + ADMIN_CONFIG_CACHE_TTL_MS,
    });
    return config;
  } catch {
    return cloneDefaults();
  }
}

async function resolveUserFeatureConfig(user) {
  if (!user) return cloneDefaults();
  if (user.role === 'superadmin') return cloneDefaults();
  if (user.role === 'admin') {
    if (user.featureConfig) return normalizeFeatureConfig(user.featureConfig);
    return resolveAdminFeatureConfigByAdminId(user.id || user._id);
  }
  return resolveAdminFeatureConfigByAdminId(user.adminId);
}

function requireFeature(moduleKey) {
  return async (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    if (req.user.role === 'superadmin') return next();
    const cfg = req.user.featureConfig || (await resolveUserFeatureConfig(req.user));
    if (cfg?.modules?.[moduleKey] === false) {
      return res.status(403).json({
        error: 'This feature is disabled for your organization by Super Admin.',
        featureKey: moduleKey,
      });
    }
    return next();
  };
}

module.exports = {
  ALL_MODULE_KEYS,
  DEFAULT_MODULES,
  PARTIAL_MODULES,
  DEFAULT_ADMIN_FEATURE_CONFIG,
  normalizeFeatureConfig,
  resolveAdminFeatureConfigByAdminId,
  resolveUserFeatureConfig,
  requireFeature,
  invalidateAdminConfigCache,
  clearAdminConfigCache,
};
