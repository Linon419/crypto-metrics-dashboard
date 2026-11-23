// src/redux/slices/authSlice.js
import { createSlice } from '@reduxjs/toolkit';
import { resetDataCache } from '../../services/dataCache';

function readStoredToken() {
  try {
    return localStorage.getItem('token') || null;
  } catch {
    return null;
  }
}

function readStoredUser() {
  try {
    const raw = localStorage.getItem('user');
    if (!raw || raw === 'undefined' || raw === 'null') return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    try {
      localStorage.removeItem('user');
    } catch {
      // ignore storage failure
    }
    return null;
  }
}

function persistAuthSession(token, user) {
  try {
    if (token) {
      localStorage.setItem('token', token);
    }
    if (user && typeof user === 'object') {
      localStorage.setItem('user', JSON.stringify(user));
    }
  } catch {
    // ignore storage quota / privacy errors
  }
}

function clearStoredSession() {
  try {
    localStorage.removeItem('token');
    localStorage.removeItem('user');
    localStorage.removeItem('favoriteCrypto');
  } catch {
    // ignore storage failure
  }
  resetDataCache();
}

const initialToken = readStoredToken();

const initialState = {
  token: initialToken,
  isAuthenticated: Boolean(initialToken),
  user: initialToken ? readStoredUser() : null,
  loading: false,
  error: null
};

const authSlice = createSlice({
  name: 'auth',
  initialState,
  reducers: {
    loginStart(state) {
      state.loading = true;
      state.error = null;
    },
    loginSuccess(state, action) {
      const nextToken = action.payload?.token || state.token;
      const nextUser = action.payload?.user ?? state.user;
      // 如果切换到不同用户，先清空内存缓存防串号
      if (state.user?.id && nextUser?.id && state.user.id !== nextUser.id) {
        resetDataCache();
        try {
          localStorage.removeItem('favoriteCrypto');
        } catch {
          // ignore
        }
      }
      state.loading = false;
      state.isAuthenticated = Boolean(nextToken);
      state.token = nextToken;
      state.user = nextUser;
      persistAuthSession(nextToken, nextUser);
    },
    tokenRenewed(state, action) {
      const nextToken = action.payload;
      if (!nextToken) return;
      state.token = nextToken;
      state.isAuthenticated = true;
      persistAuthSession(nextToken, null);
    },
    syncAuthFromStorage(state) {
      const nextToken = readStoredToken();
      if (!nextToken) {
        state.isAuthenticated = false;
        state.token = null;
        state.user = null;
        resetDataCache();
        return;
      }
      state.token = nextToken;
      state.isAuthenticated = true;
      state.user = readStoredUser() || state.user;
    },
    loginFailure(state, action) {
      state.loading = false;
      state.error = action.payload;
    },
    registerStart(state) {
      state.loading = true;
      state.error = null;
    },
    registerSuccess(state, action) {
      resetDataCache();
      try {
        localStorage.removeItem('favoriteCrypto');
      } catch {
        // ignore
      }
      state.loading = false;
      state.isAuthenticated = true;
      state.token = action.payload.token;
      state.user = action.payload.user;
      persistAuthSession(action.payload.token, action.payload.user);
    },
    registerFailure(state, action) {
      state.loading = false;
      state.error = action.payload;
    },
    logout(state) {
      state.isAuthenticated = false;
      state.token = null;
      state.user = null;
      clearStoredSession();
    },
    clearError(state) {
      state.error = null;
    }
  }
});

export const { 
  loginStart, loginSuccess, loginFailure,
  registerStart, registerSuccess, registerFailure,
  tokenRenewed, syncAuthFromStorage,
  logout, clearError
} = authSlice.actions;

export default authSlice.reducer;