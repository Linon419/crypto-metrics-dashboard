// src/services/apiClient.js
// API 基地址解析、axios 实例与拦截器、数据缓存、通用重试。
// 从 api.js 拆出，逻辑未改动。
import axios from 'axios';
import {
  AUTH_SESSION_EVENT,
  dataCache,
  dispatchAuthSessionEvent,
  resetDataCache,
} from './dataCache';

// --- 1. 运行时 API 基地址配置 ---
// 默认的 API 基地址，主要用于本地开发或作为备用
let effectiveApiBaseUrl = 'http://localhost:3001/api'; // 本地开发默认指向后端开发端口

// 检查 window.runtimeConfig 是否存在并且包含 API_BASE_URL (由后端 /app-config.js 提供)
if (window.runtimeConfig && typeof window.runtimeConfig.API_BASE_URL === 'string') {
  effectiveApiBaseUrl = window.runtimeConfig.API_BASE_URL;
  console.log('[API Client] Using runtime API_BASE_URL:', effectiveApiBaseUrl);
} else {
  // 如果是生产环境但配置未加载，这可能是一个严重问题
  if (process.env.NODE_ENV === 'production') {
    console.error(
      '[API Client] CRITICAL: Runtime configuration (window.runtimeConfig.API_BASE_URL) not found in production. Falling back to default, which might be incorrect:',
      effectiveApiBaseUrl
    );
  } else {
    console.warn(
      '[API Client] Runtime configuration (window.runtimeConfig.API_BASE_URL) not found. Using default for development:',
      effectiveApiBaseUrl
    );
  }
  if (window.runtimeConfig && window.runtimeConfig.error) {
    console.error('[API Client] Server reported configuration error:', window.runtimeConfig.error);
  }
}
// --- 结束运行时 API 基地址配置 ---

function extractBearerToken(headerValue) {
  if (!headerValue || typeof headerValue !== 'string') return '';
  const [scheme, token] = headerValue.trim().split(/\s+/);
  return scheme?.toLowerCase() === 'bearer' ? (token || '') : '';
}

function isNonSessionAuthEndpoint(url = '') {
  const normalized = String(url);
  return normalized.includes('/auth/login') || normalized.includes('/auth/register');
}


const api = axios.create({
  baseURL: effectiveApiBaseUrl, // 使用动态获取的基地址
  timeout: 60000, // 默认60秒超时
  headers: {
    'Content-Type': 'application/json'
  }
});


// --- 3. Axios 拦截器 ---
// 请求拦截器：添加认证 Token
api.interceptors.request.use(
  (config) => {
    const token = localStorage.getItem('token');
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    
    // 收藏功能现在只使用用户ID，不需要设备ID
    
    return config;
  },
  (error) => {
    console.error('[API Request Interceptor Error]', error);
    return Promise.reject(error);
  }
);

// 响应拦截器：处理滑动续期与认证错误 (401) - 应该先于通用错误/日志拦截器
api.interceptors.response.use(
  (response) => {
    const renewedToken = response?.headers?.['x-renewed-token']
      || response?.headers?.['X-Renewed-Token'];
    if (renewedToken && typeof window !== 'undefined') {
      try {
        const currentToken = localStorage.getItem('token');
        const requestToken = extractBearerToken(
          response?.config?.headers?.Authorization || response?.config?.headers?.authorization
        );
        // 仅当本次请求携带的就是当前活跃 Token 时才替换，防止旧在途请求覆盖新登录会话
        if (!currentToken || !requestToken || currentToken === requestToken) {
          localStorage.setItem('token', renewedToken);
          dispatchAuthSessionEvent({ type: 'renewed', token: renewedToken });
        }
      } catch {
        // ignore storage errors
      }
    }
    return response;
  },
  (error) => {
    // 账号仍在使用初始密码：后端锁定业务接口，等待用户在强制弹窗中改密，不清 token 也不跳转
    if (
      error.response
      && error.response.status === 403
      && error.response.data?.code === 'PASSWORD_CHANGE_REQUIRED'
    ) {
      error.passwordChangeRequired = true;
      return Promise.reject(error);
    }

    const requestUrl = error.config?.url || '';
    if (error.response && error.response.status === 401 && !isNonSessionAuthEndpoint(requestUrl)) {
      const currentToken = typeof window !== 'undefined' ? localStorage.getItem('token') : null;
      const requestToken = extractBearerToken(
        error.config?.headers?.Authorization || error.config?.headers?.authorization
      );
      // 若在途旧请求带的旧 Token 401，而本地已经换成了新 Token，不误清当前会话
      if (!requestToken || !currentToken || requestToken === currentToken) {
        console.warn('[API Auth Error] Received 401 Unauthorized. Clearing session.');
        try {
          localStorage.removeItem('token');
          localStorage.removeItem('user');
          localStorage.removeItem('favoriteCrypto');
        } catch {
          // ignore
        }
        resetDataCache();
        dispatchAuthSessionEvent({ type: 'unauthorized' });
      }
    }
    return Promise.reject(error); // 重要的是将原始错误继续传递
  }
);

// 响应拦截器：通用日志和错误包装 - 在401处理之后
api.interceptors.response.use(
  response => {
    // console.log(`[API Success] ${response.config.method?.toUpperCase()} ${response.config.url}`, response.status, response.data);
    return response;
  },
  error => {
    const config = error.config || {};
    const url = config.url || '未知请求';
    const method = config.method?.toUpperCase() || '请求';

    if (error.response) {
      // 服务器响应了错误状态码
      console.error(`[API Error] ${method} ${url} responded with ${error.response.status}:`, error.response.data);
    } else if (error.request) {
      // 请求已发出，但没有收到响应 (例如网络错误, 超时)
      console.error(`[API Error] No response received for ${method} ${url}:`, error.request);
    } else {
      // 设置请求时发生了一些事情，触发了错误
      console.error(`[API Error] Error setting up request for ${method} ${url}:`, error.message);
    }

    // 为上层调用者提供一个统一的错误对象或消息
    // 保持原始错误信息，但可以附加一个更友好的消息
    const errorMessage = error.response?.data?.message || // 后端自定义的 message
                         error.response?.data?.error ||   // 后端自定义的 error
                         error.message ||                 // Axios 或网络错误消息
                         '网络请求失败，请稍后重试';
    
    // 可以创建一个新的错误对象，包含更多上下文，或者直接修改原始错误
    // 为了让上层 catch 块能访问 error.response.data，最好是 reject(error)
    // 但如果想统一错误消息，可以创建一个新 Error
    // return Promise.reject(new Error(errorMessage));
    // 或者，为了保留 error.response 等属性:
    error.displayMessage = errorMessage; // 添加一个易于显示的属性
    return Promise.reject(error);
  }
);
// --- 结束 Axios 拦截器 ---


// --- 设备ID函数已移除，收藏功能现在只使用用户ID ---


// --- 4. 认证 API 调用 ---

// 4xx 属于请求本身的问题（权限、参数、依赖冲突），重试只会重复副作用并让用户干等；
// 只有这几个明确表示"稍后再试"的客户端状态码才值得重试。
const RETRYABLE_CLIENT_STATUSES = new Set([408, 425, 429]);

function isRetryableApiError(error) {
  const status = error?.response?.status;
  // 网络错误、超时等没有响应状态码，仍按临时故障处理
  if (typeof status !== 'number') return true;
  if (status >= 400 && status < 500) return RETRYABLE_CLIENT_STATUSES.has(status);
  return true;
}

async function callApiWithRetry(apiCall, maxRetries = 3, initialRetryDelay = 2000) {
  let lastError;
  let retryDelay = initialRetryDelay;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      // console.log(`API Call Attempt ${attempt}/${maxRetries}...`);
      return await apiCall();
    } catch (error) {
      lastError = error;
      console.warn(`API Call Attempt ${attempt}/${maxRetries} failed:`, error.displayMessage || error.message);
      // 不对不可重试的 4xx（401/403 权限、409 依赖冲突等）进行重试
      if (!isRetryableApiError(error)) {
        console.log(`Skipping retry for ${error.response.status} error.`);
        throw lastError;
      }
      if (attempt < maxRetries) {
        const currentDelay = retryDelay;
        console.log(`Retrying in ${currentDelay / 1000} seconds...`);
        await new Promise(resolve => setTimeout(resolve, currentDelay));
        retryDelay = Math.min(retryDelay * 1.5, 30000); // 增加延迟，但设置上限
      }
    }
  }
  console.error(`API Call failed after ${maxRetries} retries.`);
  throw lastError;
}
// --- 结束重试功能封装 ---


// --- 6. 数据提交和获取 API 调用 ---

export {
  AUTH_SESSION_EVENT,
  api,
  dataCache,
  resetDataCache,
  callApiWithRetry,
  isRetryableApiError,
  effectiveApiBaseUrl,
};
export default api;
