import React, { useRef, useState } from 'react'
import { useEscape } from '../lib/useEscape'
import { useWindowMotion } from '../lib/window-motion'
import { createPortal } from 'react-dom'
import { oauthUrl, signIn, signUp, startGuest } from '../api/client'
import { IconCheck, IconClose } from './Icons'
import LiquidIndicator from './LiquidIndicator'
import '../styles/members.css'

// The web demo's sign-in: a name and password, or GitHub / Google when the server has them set up
// (`oauth`). `mode` is 'login' | 'register'; `reason` says why it opened (e.g. importing needs an account).
// `importing` names what someone was about to import (or, with other words around it, to send): it is kept
// and starts once they are in, so the quickest way in, the guest account, comes first.

const TITLE = { login: '登录', register: '注册账号' }
const PROVIDER = { github: 'GitHub', google: 'Google' }

export default function MemberDialog({ mode: initial = 'login', reason = '', importing = '', entranceOrigin, oauth = [], onLeave, onDone, onClose }) {
  useEscape(onClose)
  const kept = importing && { lead: '已选好', then: '登录后自动开始解析', ...(typeof importing === 'string' ? { name: importing } : importing) }
  const panel = useWindowMotion(entranceOrigin)
  const tabsRef = useRef(null)
  const [mode, setMode] = useState(initial)
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const submit = async (event) => {
    event.preventDefault()
    const trimmed = name.trim()
    if (mode === 'register') {
      if (trimmed.length < 2 || trimmed.length > 20) {
        setError('用户名需为 2～20 个字，支持中英文、数字、下划线和短横线。')
        return
      }
      if (password.length < 6 || !password.trim()) {
        setError('密码至少 6 位，且不能全为空格。')
        return
      }
      if (password !== confirmPassword) {
        setError('两次输入的密码不一致，请检查后重试。')
        return
      }
    }
    setBusy(true)
    setError('')
    try {
      if (mode === 'login') await signIn(trimmed, password)
      else await signUp(trimmed, password)
      await onDone(mode)
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  const switchTo = (next) => { setMode(next); setConfirmPassword(''); setError('') }
  const guest = async () => {
    setBusy(true)
    setError('')
    try {
      await startGuest()
      await onDone('guest')
    } catch (err) {
      setError(err.message)
      setBusy(false)
    }
  }

  return createPortal(
    <div className="overlay member-overlay" onClick={(e) => e.target === e.currentTarget && onClose?.()}>
      <form ref={panel} className="sheet member-dialog" role="dialog" aria-modal="true" aria-label={TITLE[mode]} onSubmit={submit}>
        <header className="sheet__head">
          <h2 className="sheet__name">{TITLE[mode]}</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭"><IconClose /></button>
        </header>
        <div className="sheet__body">
        {importing ? (
          <section className="member-dialog__first" aria-label="马上开始">
            <p className="member-dialog__kept"><IconCheck size={16} /><span>{kept.lead} <strong>{kept.name}</strong>，{kept.then}</span></p>
            <button type="button" className="btn btn--dark member-dialog__go" onClick={guest} disabled={busy}>{busy ? '请稍候…' : '游客体验，马上开始'}</button>
            <p className="member-dialog__small">免注册，内容只保存在当前浏览器。想在其他设备上接着用，请登录账号：</p>
          </section>
        ) : null}
        <div ref={tabsRef} className="member-dialog__tabs" role="tablist" aria-label="账号操作">
          <LiquidIndicator
            containerRef={tabsRef}
            activeKey={mode}
            axis="horizontal"
          />
          <button type="button" role="tab" aria-selected={mode === 'login'}
            className={`member-dialog__tab${mode === 'login' ? ' member-dialog__tab--active' : ''}`}
            onClick={() => switchTo('login')}>
            账号登录
          </button>
          <button type="button" role="tab" aria-selected={mode === 'register'}
            className={`member-dialog__tab${mode === 'register' ? ' member-dialog__tab--active' : ''}`}
            onClick={() => switchTo('register')}>
            注册新账号
          </button>
        </div>
        <p className="sheet__note">
          {reason || (mode === 'register'
            ? '注册正式账号后，会话历史、学习题库与云端备份按账号严格隔离，换电脑或手机登录均可访问。'
            : '使用用户名和密码登录，仅展示当前账号的视频会话、学习记录与云端备份。')}
        </p>
        {oauth.length ? (
          <div className="member-dialog__oauth">
            {oauth.map((p) => <a key={p} className="btn btn--ghost member-dialog__provider" href={oauthUrl(p)} onClick={onLeave}>用 {PROVIDER[p] || p} 登录</a>)}
            {importing ? <span className="member-dialog__small">会离开本页，回来后文件要重新选择</span> : null}
            <span className="member-dialog__or">或用用户名{mode === 'register' ? '注册' : '登录'}</span>
          </div>
        ) : null}
        <label className="field">
          <span className="field__label">用户名{mode === 'register' ? '（2～20 位中英文、数字、_ 或 -）' : ''}</span>
          <input className="field__input" placeholder={mode === 'register' ? '例如：linyi_2026' : '请输入用户名'} value={name} onChange={(e) => setName(e.target.value)} autoFocus autoComplete="username" />
        </label>
        <label className="field">
          <span className="field__label">
            <span>密码{mode === 'register' ? '（至少 6 位）' : ''}</span>
            <button type="button" className="member-dialog__toggle-pw" onClick={() => setShowPassword((v) => !v)}>
              {showPassword ? '隐藏' : '显示'}
            </button>
          </span>
          <input className="field__input" placeholder={mode === 'register' ? '请设置至少 6 位密码' : '请输入密码'} type={showPassword ? 'text' : 'password'} value={password} onChange={(e) => setPassword(e.target.value)}
            autoComplete={mode === 'register' ? 'new-password' : 'current-password'} />
        </label>
        {mode === 'register' ? (
          <label className="field">
            <span className="field__label">确认密码</span>
            <input className="field__input" placeholder="请再次输入密码" type={showPassword ? 'text' : 'password'} value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)}
              autoComplete="new-password" />
          </label>
        ) : null}
        {error ? <p className="field-error" role="alert">{error}</p> : null}
        <div className="member-dialog__actions">
          <span className="member-dialog__switch">
            {mode === 'login'
              ? <button type="button" onClick={() => switchTo('register')}>没有账号？去注册</button>
              : <button type="button" onClick={() => switchTo('login')}>已有账号？去登录</button>}
          </span>
          <button type="submit" className="btn btn--dark" disabled={busy || !name.trim() || !password || (mode === 'register' && !confirmPassword)}>
            {busy ? '请稍候…' : mode === 'login' ? '立即登录' : '完成注册'}
          </button>
        </div>
        {importing ? null : (
          <button type="button" className="member-dialog__guest" onClick={guest} disabled={busy}>
            <strong>游客体验（免注册）</strong>
            <span>仅保存在当前浏览器中，不支持云端 RDS/OBS 跨设备同步。</span>
          </button>
        )}
        </div>
      </form>
    </div>,
    document.body,
  )
}
