// src/components/ProtectedRoute.jsx
import React, { useEffect, useState } from 'react';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useSelector, useDispatch } from 'react-redux';
import { Spin } from 'antd';
import { verifyToken } from '../services/api';
import { loginSuccess, logout } from '../redux/slices/authSlice';

let lastVerifiedToken = null;

export function resetVerifiedTokenMemo() {
  lastVerifiedToken = null;
}

function ProtectedRoute({ children }) {
  const location = useLocation();
  const dispatch = useDispatch();
  const { isAuthenticated, token, user, loading } = useSelector(state => state.auth);
  const storedToken = (() => {
    try {
      return localStorage.getItem('token');
    } catch {
      return null;
    }
  })();
  const effectiveToken = storedToken || token;
  const needsInitialVerify = Boolean(effectiveToken) && (lastVerifiedToken !== effectiveToken || !user);
  const [verifying, setVerifying] = useState(needsInitialVerify);

  useEffect(() => {
    let cancelled = false;

    const verifyAuth = async () => {
      let currentStoredToken = null;
      try {
        currentStoredToken = localStorage.getItem('token');
      } catch {
        currentStoredToken = null;
      }

      if (!currentStoredToken) {
        lastVerifiedToken = null;
        if (isAuthenticated) {
          dispatch(logout());
        }
        if (!cancelled) setVerifying(false);
        return;
      }

      if (lastVerifiedToken === currentStoredToken && user) {
        if (!cancelled) setVerifying(false);
        return;
      }

      if (!user && !cancelled) {
        setVerifying(true);
      }

      try {
        const data = await verifyToken();
        if (cancelled) return;
        const latestToken = data.token || localStorage.getItem('token') || currentStoredToken;
        lastVerifiedToken = latestToken;
        dispatch(loginSuccess({
          token: latestToken,
          user: data.user,
        }));
      } catch (error) {
        if (cancelled) return;
        const status = error?.response?.status;
        // 仅在服务端明确返回 401 时清除登录态；网络闪断/超时/5xx 保留本地缓存会话防误踢
        if (status === 401) {
          console.error('Token verification rejected (401):', error);
          lastVerifiedToken = null;
          dispatch(logout());
        } else {
          console.warn('Token verification transient failure, keeping cached session:', error?.message || error);
        }
      } finally {
        if (!cancelled) setVerifying(false);
      }
    };

    verifyAuth();
    return () => {
      cancelled = true;
    };
  }, [dispatch, effectiveToken, isAuthenticated, user]);

  // Show loading spinner while verifying token (only when no cached user yet)
  if ((verifying && !user) || loading) {
    return (
      <div className="flex justify-center items-center min-h-screen">
        <Spin size="large" />
      </div>
    );
  }

  // Redirect to login if not authenticated or storage token removed
  if (!isAuthenticated || !storedToken) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }

  return children !== undefined ? children : <Outlet />;
}

export default ProtectedRoute;