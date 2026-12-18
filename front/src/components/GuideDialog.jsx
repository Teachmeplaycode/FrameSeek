import React, { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { useWindowMotion } from '../lib/window-motion'
import { IconArrowLeft, IconArrowRight, IconClose } from './Icons'
import '../styles/guide.css'

// First-visit illustrated walkthrough using real browser screenshots (Web + Desktop API Key setup).

const SHOT = (name) => `${import.meta.env.BASE_URL}brand/guide-real/${name}.webp`
const QWEN_KEYS_URL = 'https://platform.qianwenai.com/home/api-keys'

const STEPS = [
  {
    tag: '01 · 导入与提问',
    title: '导入视频链接或本地文件，点击时间标签直跳原帧',
    image: 'step-home',
    caption: '帧寻首页 · 粘贴链接或上传本地视频，开启「蜂群」可并行扫描超长无字幕视频',
    points: [
      '支持 B 站、抖音、小红书、快手等平台链接，或点击「+ 上传」导入本地视频与截图。',
      '像问老师一样直接提问；模型看不清时会自动调用补帧、局部放大和慢放工具核对画面。',
      '每条结论附带「画面 / 原声 / 画面文字」证据标签，点一下直跳原片那一帧自己核验。',
    ],
  },
  {
    tag: '02 · 网页端账号与同步',
    title: '注册正式账号，多设备隔离保存与云端备份',
    image: 'step-auth',
    caption: '网页端账号弹窗 · 支持标准用户名/密码登录注册，也可先免注册游客体验',
    points: [
      '点击右上角「登录 / 注册」创建正式账号，会话历史、学习题库与错题本按账号严格隔离。',
      '在「设置 → 备份与迁移」中可将学习快照同步到云端（华为云站点已接入正式 RDS + OBS）。',
      '换电脑或手机登录同一账号即可继续学习；不想注册也可直接点「游客体验」快速试用。',
    ],
  },
  {
    tag: '03 · 本地端申请 API Key',
    title: '本地桌面端快速上手：去千问 AI 平台申请 API Key',
    image: 'step-qwen-key',
    caption: '千问 AI 平台（platform.qianwenai.com）· 左侧「API Keys」或首页「创建 API Key」',
    points: [
      '使用 macOS / Windows 桌面端或自部署时，打开千问 AI 平台并登录账号。',
      '点击首页「2 创建 API Key」或左侧导航栏「API Keys」，新建并复制以 sk- 开头的密钥。',
      '一个千问 Key 即可一站式驱动对话、画面视觉理解、千问语音转写（ASR）与联网搜索，无需下载本地大模型。',
    ],
    link: { label: '前往千问 AI 平台申请 API Key ↗', href: QWEN_KEYS_URL },
  },
  {
    tag: '04 · 填入配置并验证',
    title: '在「设置 → 云端 API」填入密钥并测试连接',
    image: 'step-settings-api',
    caption: '帧寻设置页 · 支持千问 AI 平台、华为云 ModelArts MaaS、DeepSeek、OpenAI 与本地 Ollama',
    points: [
      '点击左下角「设置 → 云端 API」，选择「千问 AI 平台（按量）」或「华为云 ModelArts Studio（MaaS）」。',
      '粘贴刚才复制的 API Key，点击「测试连接」或「读取模型列表」确认可用后点击「保存」。',
      '本地端密钥仅保存在本机后端配置中，页面不暴露明文；数据目录完全由你自己管理。',
    ],
  },
]

export default function GuideDialog({ entranceOrigin, onClose, onStart, signedIn = true }) {
  const panel = useWindowMotion(entranceOrigin)
  const [step, setStep] = useState(0)
  const current = STEPS[step]
  const last = step === STEPS.length - 1

  useEffect(() => {
    const key = (e) => {
      if (e.key === 'Escape') onClose()
      if (e.key === 'ArrowRight' && !last) setStep((s) => s + 1)
      if (e.key === 'ArrowLeft' && step > 0) setStep((s) => s - 1)
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [last, step, onClose])

  return createPortal(
    <div className="overlay guide-overlay" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <section ref={panel} className="guide guide--tutorial" role="dialog" aria-modal="true" aria-label="快速上手图文教程">
        <header className="guide__head">
          <div className="guide__head-left">
            <span className="guide__count">图文上手教程 · {step + 1}/{STEPS.length}</span>
            <span className="guide__step-tag">{current.tag}</span>
          </div>
          <button type="button" className="guide__skip" onClick={onClose}>跳过 <IconClose size={12} /></button>
        </header>

        <figure className="guide-shot">
          <div className="guide-shot__frame">
            <img src={SHOT(current.image)} alt={current.caption} draggable="false" />
          </div>
          <figcaption className="guide-shot__caption">{current.caption}</figcaption>
        </figure>

        <div className="guide__card" aria-live="polite">
          <h2>{current.title}</h2>
          <ol className="guide__points">
            {current.points.map((text, idx) => (
              <li key={idx}>{text}</li>
            ))}
          </ol>
          {current.link ? (
            <a className="guide__ext-link" href={current.link.href} target="_blank" rel="noopener noreferrer">
              {current.link.label}
            </a>
          ) : null}
        </div>

        <footer className="guide__foot">
          <div className="guide__dots" role="tablist" aria-label="步骤">
            {STEPS.map((s, i) => (
              <button key={i} type="button" role="tab" aria-selected={i === step} aria-label={`第 ${i + 1} 步：${s.title}`}
                className={`guide__dot${i === step ? ' is-on' : ''}`} onClick={() => setStep(i)} />
            ))}
          </div>
          <div className="guide__nav">
            {step > 0 ? <button type="button" className="btn btn--ghost" onClick={() => setStep(step - 1)}><IconArrowLeft size={12} /> 上一步</button> : null}
            {last ? (
              <button type="button" className="btn btn--dark" onClick={onStart}>{signedIn ? '开始使用' : '登录 / 注册并开始'}</button>
            ) : (
              <button type="button" className="btn btn--dark" onClick={() => setStep(step + 1)}>下一步 <IconArrowRight size={12} /></button>
            )}
          </div>
        </footer>
      </section>
    </div>,
    document.body,
  )
}
