/**
 * Cloud Sync Adapter - Supabase PostgREST integration
 * Supports authenticated user-scoped sync when Supabase Auth is available.
 */

const CloudSyncAdapter = (() => {
  const REQUEST_TIMEOUT_MS = 8000;
  const AUTH_SESSION_STORAGE_KEY = 'monthly_quran_supabase_session';
  let authClient = null;
  let authClientKey = '';
  const authStateListeners = new Set();

  function warn(...args) {
    if (typeof Logger !== 'undefined' && Logger && typeof Logger.warn === 'function') {
      Logger.warn(...args);
    }
  }

  function getConfig() {
    const supabaseConfig = (typeof env !== 'undefined' && env && env.supabase) ? env.supabase : {};

    const url = typeof supabaseConfig.url === 'string' ? supabaseConfig.url.trim() : '';
    const anonKey = typeof supabaseConfig.anonKey === 'string' ? supabaseConfig.anonKey.trim() : '';
    const table = typeof supabaseConfig.table === 'string' && supabaseConfig.table.trim()
      ? supabaseConfig.table.trim().replace(/[^a-zA-Z0-9_]/g, '')
      : 'monthly_quran_user_data';
    const userColumn = typeof supabaseConfig.userColumn === 'string' && supabaseConfig.userColumn.trim()
      ? supabaseConfig.userColumn.trim().replace(/[^a-zA-Z0-9_]/g, '')
      : 'id';
    const rowId = typeof supabaseConfig.rowId === 'string' && supabaseConfig.rowId.trim()
      ? supabaseConfig.rowId.trim()
      : 'default';
    const authEnabled = supabaseConfig.authEnabled !== false;

    return {
      url: url.replace(/\/+$/, ''),
      anonKey,
      table,
      userColumn,
      rowId,
      authEnabled
    };
  }

  function isConfigured() {
    const config = getConfig();
    return !!(config.url && config.anonKey && config.table);
  }

  function isAuthEnabled() {
    const config = getConfig();
    return !!config.authEnabled;
  }

  function isAuthSdkAvailable() {
    return !!(
      typeof window !== 'undefined'
      && window.supabase
      && typeof window.supabase.createClient === 'function'
    );
  }

  function getAuthClient() {
    if (!isConfigured()) {
      return null;
    }

    const config = getConfig();
    if (!config.authEnabled || !isAuthSdkAvailable()) {
      return null;
    }

    const nextKey = `${config.url}|${config.anonKey}`;
    if (!authClient || authClientKey !== nextKey) {
      authClient = window.supabase.createClient(config.url, config.anonKey, {
        auth: {
          autoRefreshToken: true,
          persistSession: true,
          detectSessionInUrl: true
        }
      });
      authClientKey = nextKey;
    }

    return authClient;
  }

  function createAuthHeaders(anonKey, accessToken = '') {
    const headers = {
      apikey: anonKey,
      'Content-Type': 'application/json'
    };

    if (accessToken) {
      headers.Authorization = `Bearer ${accessToken}`;
    }

    return headers;
  }

  function parseAuthErrorMessage(payload, fallbackMessage) {
    if (!payload || typeof payload !== 'object') {
      return fallbackMessage;
    }

    return payload.msg || payload.message || payload.error_description || payload.error || fallbackMessage;
  }

  function readStoredSession() {
    if (typeof localStorage === 'undefined') {
      return null;
    }

    try {
      const raw = localStorage.getItem(AUTH_SESSION_STORAGE_KEY);
      if (!raw) {
        return null;
      }

      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') {
        return null;
      }

      if (!parsed.access_token || !parsed.user || !parsed.user.id) {
        return null;
      }

      return parsed;
    } catch (_error) {
      return null;
    }
  }

  function writeStoredSession(session) {
    if (typeof localStorage === 'undefined') {
      return;
    }

    try {
      localStorage.setItem(AUTH_SESSION_STORAGE_KEY, JSON.stringify(session));
    } catch (_error) {
      // Ignore storage failures
    }
  }

  function clearStoredSession() {
    if (typeof localStorage === 'undefined') {
      return;
    }

    try {
      localStorage.removeItem(AUTH_SESSION_STORAGE_KEY);
    } catch (_error) {
      // Ignore storage failures
    }
  }

  function normalizeSessionFromAuthPayload(payload) {
    if (!payload || !payload.access_token || !payload.user || !payload.user.id) {
      return null;
    }

    const nowInSeconds = Math.floor(Date.now() / 1000);
    const expiresAt = typeof payload.expires_at === 'number'
      ? payload.expires_at
      : nowInSeconds + (typeof payload.expires_in === 'number' ? payload.expires_in : 0);

    return {
      access_token: payload.access_token,
      refresh_token: payload.refresh_token || '',
      expires_at: expiresAt,
      user: payload.user
    };
  }

  function notifyAuthStateListeners(event, session) {
    authStateListeners.forEach(listener => {
      try {
        listener(event, session || null);
      } catch (_error) {
        // Ignore listener callback failures
      }
    });
  }

  async function refreshStoredSession(config, session) {
    if (!session || !session.refresh_token) {
      return session;
    }

    const nowInSeconds = Math.floor(Date.now() / 1000);
    const expiryBufferSeconds = 30;
    if (session.expires_at && session.expires_at > nowInSeconds + expiryBufferSeconds) {
      return session;
    }

    try {
      const endpoint = `${config.url}/auth/v1/token?grant_type=refresh_token`;
      const response = await fetchWithTimeout(endpoint, {
        method: 'POST',
        headers: createAuthHeaders(config.anonKey),
        body: JSON.stringify({ refresh_token: session.refresh_token })
      });

      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        clearStoredSession();
        notifyAuthStateListeners('SIGNED_OUT', null);
        return null;
      }

      const refreshedSession = normalizeSessionFromAuthPayload(payload);
      if (!refreshedSession) {
        clearStoredSession();
        notifyAuthStateListeners('SIGNED_OUT', null);
        return null;
      }

      writeStoredSession(refreshedSession);
      notifyAuthStateListeners('TOKEN_REFRESHED', refreshedSession);
      return refreshedSession;
    } catch (error) {
      warn('Cloud auth refresh skipped:', error);
      return session;
    }
  }

  async function getSessionAndUser() {
    const client = getAuthClient();
    if (client) {
      try {
        const { data, error } = await client.auth.getSession();
        if (error) {
          warn('Cloud auth session fetch skipped:', error);
          return { session: null, user: null };
        }

        const session = data && data.session ? data.session : null;
        const user = session && session.user ? session.user : null;
        return { session, user };
      } catch (error) {
        warn('Cloud auth session fetch skipped:', error);
        return { session: null, user: null };
      }
    }

    const config = getConfig();
    if (!config.authEnabled) {
      return { session: null, user: null };
    }

    try {
      const existingSession = readStoredSession();
      const session = await refreshStoredSession(config, existingSession);
      const user = session && session.user ? session.user : null;
      if (!session || !user) {
        return { session: null, user: null };
      }

      return { session, user };
    } catch (error) {
      warn('Cloud auth session fetch skipped:', error);
      return { session: null, user: null };
    }
  }

  function createHeaders(anonKey, accessToken = '', extraHeaders = {}) {
    return {
      apikey: anonKey,
      Authorization: `Bearer ${accessToken || anonKey}`,
      'Content-Type': 'application/json',
      ...extraHeaders
    };
  }

  async function resolveSyncTarget() {
    const config = getConfig();

    if (!config.authEnabled) {
      if (!config.rowId) {
        return null;
      }

      return {
        column: 'id',
        value: config.rowId,
        token: ''
      };
    }

    const { session, user } = await getSessionAndUser();
    if (!session || !session.access_token || !user || !user.id) {
      return null;
    }

    return {
      column: config.userColumn,
      value: user.id,
      token: session.access_token,
      user
    };
  }

  async function fetchWithTimeout(url, options, timeoutMs = REQUEST_TIMEOUT_MS) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      return await fetch(url, {
        ...options,
        signal: controller.signal
      });
    } finally {
      clearTimeout(timeoutId);
    }
  }

  async function fetchUserData(options = {}) {
    if (!isConfigured()) {
      return null;
    }

    const config = getConfig();
    const timeoutMs = typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : REQUEST_TIMEOUT_MS;
    const target = await resolveSyncTarget();
    if (!target) {
      return null;
    }

    const query = `${target.column}=eq.${encodeURIComponent(target.value)}&select=data,updated_at&limit=1`;
    const endpoint = `${config.url}/rest/v1/${config.table}?${query}`;

    try {
      const response = await fetchWithTimeout(endpoint, {
        method: 'GET',
        headers: createHeaders(config.anonKey, target.token)
      }, timeoutMs);

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const rows = await response.json();
      if (!Array.isArray(rows) || !rows.length) {
        return null;
      }

      const row = rows[0];
      return row && row.data && typeof row.data === 'object' ? row.data : null;
    } catch (error) {
      warn('Cloud sync fetch skipped:', error);
      return null;
    }
  }

  async function pushUserData(data) {
    if (!isConfigured()) {
      return false;
    }

    const config = getConfig();
    const target = await resolveSyncTarget();
    if (!target) {
      return false;
    }

    const endpoint = `${config.url}/rest/v1/${config.table}?on_conflict=${target.column}`;
    const payload = [{
      [target.column]: target.value,
      data,
      updated_at: new Date().toISOString()
    }];

    try {
      const response = await fetchWithTimeout(endpoint, {
        method: 'POST',
        headers: createHeaders(config.anonKey, target.token, {
          Prefer: 'resolution=merge-duplicates,return=minimal'
        }),
        body: JSON.stringify(payload)
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      return true;
    } catch (error) {
      warn('Cloud sync push skipped:', error);
      return false;
    }
  }

  async function getAuthStatus() {
    if (!isConfigured()) {
      return {
        isConfigured: false,
        authEnabled: false,
        sdkAvailable: false,
        isAuthenticated: false,
        user: null
      };
    }

    const config = getConfig();
    const sdkAvailable = isAuthSdkAvailable();

    if (!config.authEnabled) {
      return {
        isConfigured: true,
        authEnabled: false,
        sdkAvailable,
        isAuthenticated: false,
        user: null
      };
    }

    const { session, user } = await getSessionAndUser();
    const isAuthenticated = !!(session && session.access_token && user && user.id);

    return {
      isConfigured: true,
      authEnabled: true,
      sdkAvailable: true,
      isAuthenticated,
      user: isAuthenticated ? user : null
    };
  }

  async function signInWithPassword(email, password) {
    const client = getAuthClient();
    if (client) {
      try {
        const { error, data } = await client.auth.signInWithPassword({
          email: (email || '').trim(),
          password: password || ''
        });

        if (error) {
          return {
            success: false,
            error: error.message || 'Unable to sign in.'
          };
        }

        return {
          success: true,
          user: data && data.user ? data.user : null,
          error: null
        };
      } catch (error) {
        warn('Cloud sign in skipped:', error);
        return {
          success: false,
          error: error && error.message ? error.message : 'Unable to sign in.'
        };
      }
    }

    const config = getConfig();
    if (!config.authEnabled || !isConfigured()) {
      return {
        success: false,
        error: 'Supabase Auth is unavailable in this environment.'
      };
    }

    try {
      const endpoint = `${config.url}/auth/v1/token?grant_type=password`;
      const response = await fetchWithTimeout(endpoint, {
        method: 'POST',
        headers: createAuthHeaders(config.anonKey),
        body: JSON.stringify({
          email: (email || '').trim(),
          password: password || ''
        })
      });

      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        return {
          success: false,
          error: parseAuthErrorMessage(payload, 'Unable to sign in.')
        };
      }

      const session = normalizeSessionFromAuthPayload(payload);
      if (!session) {
        return {
          success: false,
          error: 'Unable to sign in.'
        };
      }

      writeStoredSession(session);
      notifyAuthStateListeners('SIGNED_IN', session);
      return {
        success: true,
        user: session.user,
        error: null
      };
    } catch (error) {
      warn('Cloud sign in skipped:', error);
      return {
        success: false,
        error: error && error.message ? error.message : 'Unable to sign in.'
      };
    }
  }

  async function signUp(email, password) {
    const client = getAuthClient();
    if (client) {
      try {
        const { error, data } = await client.auth.signUp({
          email: (email || '').trim(),
          password: password || ''
        });

        if (error) {
          return {
            success: false,
            error: error.message || 'Unable to sign up.'
          };
        }

        return {
          success: true,
          user: data && data.user ? data.user : null,
          error: null
        };
      } catch (error) {
        warn('Cloud sign up skipped:', error);
        return {
          success: false,
          error: error && error.message ? error.message : 'Unable to sign up.'
        };
      }
    }

    const config = getConfig();
    if (!config.authEnabled || !isConfigured()) {
      return {
        success: false,
        error: 'Supabase Auth is unavailable in this environment.'
      };
    }

    try {
      const endpoint = `${config.url}/auth/v1/signup`;
      const response = await fetchWithTimeout(endpoint, {
        method: 'POST',
        headers: createAuthHeaders(config.anonKey),
        body: JSON.stringify({
          email: (email || '').trim(),
          password: password || ''
        })
      });

      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        return {
          success: false,
          error: parseAuthErrorMessage(payload, 'Unable to sign up.')
        };
      }

      const session = normalizeSessionFromAuthPayload(payload);
      if (!session) {
        return {
          success: false,
          error: 'Unable to sign up.'
        };
      }

      writeStoredSession(session);
      notifyAuthStateListeners('SIGNED_UP', session);
      return {
        success: true,
        user: session.user,
        error: null
      };
    } catch (error) {
      warn('Cloud sign up skipped:', error);
      return {
        success: false,
        error: error && error.message ? error.message : 'Unable to sign up.'
      };
    }
  }

  async function signOut() {
    const client = getAuthClient();
    if (client) {
      try {
        const { error } = await client.auth.signOut();
        if (error) {
          return {
            success: false,
            error: error.message || 'Unable to sign out.'
          };
        }

        return {
          success: true,
          error: null
        };
      } catch (error) {
        warn('Cloud sign out skipped:', error);
        return {
          success: false,
          error: error && error.message ? error.message : 'Unable to sign out.'
        };
      }
    }

    const config = getConfig();
    const session = readStoredSession();

    try {
      if (session && session.access_token && isConfigured()) {
        const endpoint = `${config.url}/auth/v1/logout`;
        await fetchWithTimeout(endpoint, {
          method: 'POST',
          headers: createAuthHeaders(config.anonKey, session.access_token)
        });
      }
    } catch (error) {
      warn('Cloud sign out skipped:', error);
    }

    clearStoredSession();
    notifyAuthStateListeners('SIGNED_OUT', null);
    return {
      success: true,
      error: null
    }
  }

  function onAuthStateChange(callback) {
    const client = getAuthClient();
    if (typeof callback !== 'function') {
      return () => {};
    }

    if (!client) {
      authStateListeners.add(callback);
      callback('INITIAL_SESSION', readStoredSession());
      return () => {
        authStateListeners.delete(callback);
      };
    }

    const { data } = client.auth.onAuthStateChange((event, session) => {
      callback(event, session || null);
    });

    return () => {
      if (data && data.subscription && typeof data.subscription.unsubscribe === 'function') {
        data.subscription.unsubscribe();
      }
    };
  }

  return {
    isConfigured,
    isAuthEnabled,
    getAuthStatus,
    signInWithPassword,
    signUp,
    signOut,
    onAuthStateChange,
    fetchUserData,
    pushUserData
  };
})();

window.CloudSyncAdapter = CloudSyncAdapter;
