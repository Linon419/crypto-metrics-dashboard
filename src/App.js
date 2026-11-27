// src/App.jsx
import React, { Suspense, lazy, useEffect } from 'react';
import { BrowserRouter as Router, Routes, Route, Link, Navigate, useLocation } from 'react-router-dom';
import { ConfigProvider, Layout, Menu } from 'antd';
import { StyleProvider } from '@ant-design/cssinjs';
import { Provider, useDispatch, useSelector } from 'react-redux';
import { store } from './redux/store';
import Dashboard from './components/Dashboard';
import Login from './components/Login';
import Register from './components/Register';
import ProtectedRoute, { resetVerifiedTokenMemo } from './components/ProtectedRoute';
import AdminRoute from './components/AdminRoute';
import LoadingPlaceholder from './components/LoadingPlaceholder';
import NotificationCenter from './components/NotificationCenter';
import PasswordChangePrompt from './components/PasswordChangePrompt';
import { useAutoHideOnScroll } from './hooks/useAutoHideOnScroll';
import { AUTH_SESSION_EVENT } from './services/dataCache';
import { logout, syncAuthFromStorage, tokenRenewed } from './redux/slices/authSlice';
import './styles/mobile.css';
import './styles/design-system.css';

const { Header, Content, Footer } = Layout;

// 全站主色与顶栏一致（design-system.css 的 --cm-navy-raised），
// 替换 antd 默认亮蓝：分页、分段控件、开关、主按钮、链接都跟着统一
const APP_THEME = {
  token: {
    colorPrimary: '#0a243c',
    colorLink: '#366c91',
    borderRadius: 8,
  },
};

// 期权页带 Plotly / ECharts，远期价值页与管理页按需加载，不拖慢看板首屏
const DataInputForm = lazy(() => import('./components/DataInputForm'));
const OptionsPage = lazy(() => import('./components/OptionsPage'));
const LongTermValuePage = lazy(() => import('./components/LongTermValuePage'));
const AdminSettings = lazy(() => import('./components/AdminSettings'));

// 导航组件，只在用户已登录时显示
const NavigationMenu = () => {
  const { isAuthenticated, user } = useSelector(state => state.auth);
  const location = useLocation();
  const isDashboardRoute = location.pathname === '/' || location.pathname.startsWith('/dashboard');
  const hideGlobalNav = useAutoHideOnScroll(isAuthenticated && isDashboardRoute);

  // 如果用户未登录，不显示导航栏
  if (!isAuthenticated) {
    return null;
  }

  const activeKey = location.pathname.startsWith('/input')
    ? '2'
    : location.pathname.startsWith('/admin/settings') || location.pathname.startsWith('/users') || location.pathname.startsWith('/settings/kline-mappings')
    ? '6'
    : location.pathname.startsWith('/long-term')
    ? '7'
    : location.pathname.startsWith('/options')
    ? '5'
    : location.pathname.startsWith('/dashboard') || location.pathname === '/'
    ? '4'
    : '4';

  const menuItems = [
    { key: '4', label: <Link to="/dashboard">数据看板</Link> },
    { key: '7', label: <Link to="/long-term">远期价值</Link> },
    { key: '5', label: <Link to="/options">期权</Link> },
    ...(user?.role === 'admin'
      ? [
          { key: '2', label: <Link to="/input">数据输入</Link> },
          { key: '6', label: <Link to="/admin/settings">Admin设置</Link> },
        ]
      : []),
  ];

  return (
    <Header className={`global-nav${hideGlobalNav ? ' is-hidden-on-scroll' : ''}`}>
      <Link to="/dashboard" className="global-nav__brand">
        <span className="global-nav__mark">CM</span>
        <span>Crypto Metrics</span>
      </Link>
      <Menu theme="dark" mode="horizontal" selectedKeys={[activeKey]} items={menuItems} className="global-nav__menu" />
      <div className="global-nav__notifications">
        <NotificationCenter />
      </div>
    </Header>
  );
};

// 包装App组件，使其可访问Redux状态
const AppWithRedux = () => {
  return (
    <Provider store={store}>
      {/*
        hashPriority="high" 让 antd 生成 `.hash.ant-btn-*`（特异性 0,2,0）；
        默认的 `:where(.hash).ant-btn-*` 实际特异性为 0,1,0。

        Tailwind Preflight 的 `button, [type="button"], [type="reset"], [type="submit"]`
        里，属性选择器同样是 0,1,0，且样式表在 antd 之后注入，平手时后来者胜，
        于是主按钮的 background 被重置成 transparent；而 Preflight 不碰 color，
        antd 的白色文字保留下来——白字透明底，全站主按钮（含登录按钮）直接隐形。
      */}
      <StyleProvider hashPriority="high">
        <ConfigProvider theme={APP_THEME}>
          <AppContent />
        </ConfigProvider>
      </StyleProvider>
    </Provider>
  );
};

// 主App内容组件
const AppContent = () => {
  const dispatch = useDispatch();

  useEffect(() => {
    const handleAuthSessionEvent = (event) => {
      const detail = event?.detail;
      if (detail?.type === 'unauthorized') {
        resetVerifiedTokenMemo();
        dispatch(logout());
      } else if (detail?.type === 'renewed' && detail.token) {
        dispatch(tokenRenewed(detail.token));
      }
    };

    const handleStorageChange = (event) => {
      if (!event.key || event.key === 'token' || event.key === 'user') {
        if (event.key === 'token' && !event.newValue) {
          resetVerifiedTokenMemo();
        }
        dispatch(syncAuthFromStorage());
      }
    };

    window.addEventListener(AUTH_SESSION_EVENT, handleAuthSessionEvent);
    window.addEventListener('storage', handleStorageChange);
    return () => {
      window.removeEventListener(AUTH_SESSION_EVENT, handleAuthSessionEvent);
      window.removeEventListener('storage', handleStorageChange);
    };
  }, [dispatch]);

  return (
    <Router>
      <Layout className="min-h-screen">
        <NavigationMenu />
        <PasswordChangePrompt />

        <Content className="app-route-content">
          <Suspense fallback={<LoadingPlaceholder />}>
            <Routes>
              {/* Public routes - accessible without authentication */}
              <Route path="/login" element={<Login />} />
              <Route path="/register" element={<Register />} />

              {/* Protected routes - share one outer ProtectedRoute to avoid re-verifying on every tab switch */}
              <Route element={<ProtectedRoute />}>
                <Route path="/" element={<Dashboard />} />
                <Route path="/dashboard" element={<Dashboard />} />
                <Route path="/long-term" element={<LongTermValuePage />} />
                <Route path="/options" element={<OptionsPage />} />
                <Route path="/input" element={
                  <AdminRoute>
                    <DataInputForm />
                  </AdminRoute>
                } />
                <Route path="/users" element={
                  <AdminRoute>
                    <Navigate to="/admin/settings?tab=users" replace />
                  </AdminRoute>
                } />
                <Route path="/settings/kline-mappings" element={
                  <AdminRoute>
                    <Navigate to="/admin/settings" replace />
                  </AdminRoute>
                } />
                <Route path="/admin/settings" element={
                  <AdminRoute>
                    <AdminSettings />
                  </AdminRoute>
                } />
              </Route>

              {/* Redirect unknown routes to dashboard */}
              <Route path="*" element={<Navigate to="/dashboard" replace />} />
            </Routes>
          </Suspense>
        </Content>

        <Footer className="app-footer">加密货币指标看板 ©{new Date().getFullYear()}</Footer>
      </Layout>
    </Router>
  );
};

export default AppWithRedux;
