'use strict';

// 登录页：只做一件事——把凭据交给服务端换会话，其余交给后端判定。
// 前端不再自行判断权限，避免出现「界面能点但接口 403」的割裂体验。

(function () {
  const form = document.getElementById('login-form');
  const errEl = document.getElementById('login-error');
  const submit = document.getElementById('login-submit');

  function showError(message) {
    errEl.textContent = message ? `错误：${message}` : '';
    errEl.className = message ? 'status error' : 'status';
  }

  // 已登录就直接进主界面，避免重复登录
  fetch('/api/auth/me', { credentials: 'same-origin' })
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      if (data && data.user) window.location.replace('/');
    })
    .catch(() => {});

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    showError('');

    const email = document.getElementById('login-email').value.trim();
    const password = document.getElementById('login-password').value;

    if (!email || !password) {
      showError('请填写邮箱和口令');
      return;
    }

    submit.disabled = true;
    submit.textContent = '登录中…';
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ email, password }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const detail = data?.error?.details?.[0]?.message;
        throw new Error(detail || data?.error?.message || '登录失败');
      }
      window.location.replace('/');
    } catch (err) {
      showError(err.message);
      submit.disabled = false;
      submit.textContent = '登录';
    }
  });
})();
