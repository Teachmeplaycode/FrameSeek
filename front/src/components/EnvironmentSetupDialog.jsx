import React, { useEffect, useRef } from 'react'
import { IconCloud, IconClose, IconKey } from './Icons'
import '../styles/env-setup-dialog.css'

const QIANWEN_KEYS_URL = 'https://platform.qianwenai.com/home/api-keys'

export default function EnvironmentSetupDialog({
  open,
  onOpenSettings,
  onOpenModelSettings,
  onClose,
}) {
  const dialogRef = useRef(null)

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return undefined
    if (open) {
      if (!dialog.open) dialog.showModal()
    } else if (dialog.open) {
      dialog.close()
    }
    return undefined
  }, [open])

  return (
    <dialog
      ref={dialogRef}
      className="env-setup-dialog"
      aria-label="配置云端 API 推荐"
      onCancel={(e) => {
        e.preventDefault()
        onClose?.()
      }}
    >
      <div className="env-setup-dialog__header">
        <div>
          <h2 className="env-setup-dialog__title">推荐使用云端 API Key 快速开始</h2>
          <p className="env-setup-dialog__sub">
            无需下载本地大模型或强制安装运行环境，配置一个云端 API Key 即可直接开始视频问答、笔记整理与刷题。
          </p>
        </div>
        <button
          type="button"
          className="env-setup-dialog__close"
          aria-label="关闭提醒"
          onClick={() => onClose?.()}
        >
          <IconClose size={15} />
        </button>
      </div>

      <div className="env-setup-dialog__body">
        <div className="env-setup-dialog__section-label">首选方案 · 开箱即用</div>
        <div className="env-setup-dialog__item">
          <div className="env-setup-dialog__item-main">
            <div className="env-setup-dialog__item-top">
              <span className="env-setup-dialog__item-name">千问 AI 平台（qianwenai.com）</span>
              <span className="env-setup-dialog__badge env-setup-dialog__badge--ok">推荐 · 一站式</span>
            </div>
            <div className="env-setup-dialog__item-desc">
              填入一个千问 AI 平台 API Key，即可同时驱动对话（Qwen / DeepSeek）、画面视觉理解、千问语音转写（ASR）与联网搜索，零本地算力负担。
            </div>
          </div>
          <a
            className="env-setup-dialog__item-btn"
            href={QIANWEN_KEYS_URL}
            target="_blank"
            rel="noopener noreferrer"
          >
            <IconKey size={14} />
            <span>获取 Key</span>
          </a>
        </div>

        <div className="env-setup-dialog__item">
          <div className="env-setup-dialog__item-main">
            <div className="env-setup-dialog__item-top">
              <span className="env-setup-dialog__item-name">其他云端服务或本地 Ollama</span>
              <span className="env-setup-dialog__badge">按需可选</span>
            </div>
            <div className="env-setup-dialog__item-desc">
              也支持 DeepSeek、OpenAI 等兼容接口；本地 Ollama 模型与 FFmpeg、Alcedo、Chromium 等本地扩展均为按需可选，可随时在设置中自行安装。
            </div>
          </div>
        </div>
      </div>

      <div className="env-setup-dialog__footer">
        {onOpenSettings ? (
          <button
            type="button"
            className="env-setup-dialog__btn"
            onClick={() => {
              onClose?.()
              onOpenSettings()
            }}
          >
            本地 Ollama / 可选组件
          </button>
        ) : null}
        <div className="env-setup-dialog__actions">
          <button
            type="button"
            className="env-setup-dialog__btn"
            onClick={() => onClose?.()}
          >
            稍后再说
          </button>
          {onOpenModelSettings ? (
            <button
              type="button"
              className="env-setup-dialog__btn env-setup-dialog__btn--primary"
              onClick={() => {
                onClose?.()
                onOpenModelSettings()
              }}
            >
              <IconCloud size={15} />
              <span>去配置云端 API Key</span>
            </button>
          ) : null}
        </div>
      </div>
    </dialog>
  )
}
