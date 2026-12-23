import React from 'react'
import { useEscape } from '../lib/useEscape'
import { useWindowMotion } from '../lib/window-motion'
import { createPortal } from 'react-dom'
import { IconClose } from './Icons'
import { BRAND } from '../config/workspace'
import '../styles/guide.css'

// 文档: Web / macOS / Windows 三端使用指南、云端 API Key 配置与核心接口速查。

const SECTIONS = [
  {
    title: '帧寻是什么',
    body: [
      `帧寻（${BRAND.englishName}）是一款基于主动取证的长视频与图文理解智能体，覆盖 Web 网页端、macOS 与 Windows 桌面端。`,
      '面对长视频或无字幕画面，帧寻不靠盲猜总结，而是通过多尺度图块检索、蜂群并行扫描与按需补帧/局部放大/慢放，把可核验的原帧证据交回人手里。',
    ],
  },
  {
    title: '三端形态与数据存储（Web / macOS / Windows）',
    list: [
      'Web 网页端：打开浏览器即用，支持标准「用户名 + 密码」注册登录与账号级隔离；云端存储通过可插拔配置驱动（华为云鲲鹏站已接入正式托管 RDS PostgreSQL 18.7 与私有 OBS 快照同步，随时可按需切换存储后端）。',
      'macOS / Windows 桌面端：视频缓存、会话记录、学习题库与 API Key 完全保存在你的本机目录，自主可控，无第三方账号绑定门槛。',
      '移动端浏览：网页端已针对窄屏适配底部答题操作与工作台标签横向滑动，手机登录同一账号可随时刷题与回看证据帧。',
    ],
  },
  {
    title: '云端 API Key 配置指南（三端通用）',
    list: [
      '千问 AI 平台（推荐一站式）：打开 platform.qianwenai.com/home/api-keys 登录并创建 API Key → 在帧寻「设置 → 云端 API」选择「千问 AI 平台（按量）」粘贴密钥 → 一个 Key 同时驱动对话、视觉理解、千问语音转写（ASR）与联网搜索。',
      '华为云 ModelArts Studio（MaaS）：在「设置 → 云端 API」选择「华为云 ModelArts Studio（MaaS）」，按控制台地域核对 OpenAI 兼容端点并填入 API Key，点击「测试连接」即可调用昇腾算力模型。',
      'DeepSeek / OpenAI / 本机 Ollama：任何兼容 /v1/chat/completions 的服务均可填入 API 地址与 Key；使用本机 Ollama 时无需 API Key。',
    ],
  },
  {
    title: '核心 HTTP / SSE API 速查（三端共用后端）',
    apiRows: [
      ['GET', '/api/health · ?deep=1', '返回服务版本、public 模式及 data / database / ffmpeg / rds 深度健康状态'],
      ['POST', '/api/auth/register · /login · /logout · /guest', '网页端用户名/密码注册、登录、退出与游客体验会话'],
      ['POST', '/api/link-jobs · /api/upload', '解析视频平台链接或上传本地视频与截图建立索引'],
      ['POST', '/api/agent/run', 'SSE 流式主动取证问答，实时返回工具补看事件与可点击时间戳'],
      ['GET/POST', '/api/storage/snapshots', '云端快照清单查询与上传/拉取（华为云站点写入 RDS + 私有 OBS）'],
    ],
  },
  {
    title: '证据标签怎么看',
    chips: [
      ['frame', '画面 00:56', '原片画面，看得到的操作、目标与界面细节'],
      ['speech', '原声 00:54', '视频里说的话（语音转写）'],
      ['screentext', '画面文字 00:55', '画面上出现的字（文字识别）'],
      ['source', '资料 · 链接', '视频之外查到的资料'],
      ['knowledge', '知识', '模型自己的知识，不是视频里讲的，没有联网核实'],
      ['inference', '推断', '没有直接证据，是推出来的判断'],
    ],
    after: '每个标签的时间都会自动核对：对不上视频内容的会变灰，提醒你不要直接相信。',
  },
  {
    title: '网页题库与手机练习',
    list: [
      '正式账号默认同步新导入的题库，可在导入前关闭。已有题库需在原浏览器打开「我的题库」，逐套点「同步到账号」。手机登录同一站点和账号，进入「学习 → 我的题库」，点「刷新题库」后即可练习。',
      '同步包含题目、答案、解析、关联题图和知识点。原文件、作答、草稿和错题仅存本机。清理网站数据前，请先导出未同步的题库。',
      '「归纳知识点」会自动分批处理整套可练题，每批最多 30 题，使用一次提问额度。暂停或额度用完后，可在原浏览器点「继续归纳」。完整图谱随已同步的题库更新。',
    ],
  },
  {
    title: '支持的来源与隐私隔离',
    list: [
      '支持 B 站、抖音、小红书、快手、微博、视频号等平台链接，以及本地上传的视频和图片。',
      '账号间数据严格隔离：网页端会话、学习记录与云端备份仅当前登录账号可读写，跨账号访问一律拒绝。',
      '桌面端所有密钥与运行数据留在本地磁盘，页面端不暴露明文 API Key。',
    ],
  },
]

export default function DocsDialog({ entranceOrigin, onClose, onGuide }) {
  useEscape(onClose)
  const panel = useWindowMotion(entranceOrigin)
  return createPortal(
    <div className="overlay guide-overlay" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <section ref={panel} className="sheet docs" role="dialog" aria-modal="true" aria-label="使用与 API 文档">
        <header className="sheet__head">
          <h1 className="sheet__name">使用与 API 文档</h1>
          <div className="docs__actions">
            {onGuide ? <button type="button" className="btn btn--ghost" onClick={onGuide}>看图文上手教程</button> : null}
            <button type="button" className="icon-btn sheet__close" onClick={onClose} aria-label="关闭"><IconClose /></button>
          </div>
        </header>
        <div className="sheet__body docs__body">
          {SECTIONS.map((s) => (
            <section key={s.title} className="docs__section">
              <h2>{s.title}</h2>
              {s.body?.map((p) => <p key={p}>{p}</p>)}
              {s.list ? <ol>{s.list.map((li) => <li key={li}>{li}</li>)}</ol> : null}
              {s.apiRows ? (
                <div className="docs__api-list">
                  {s.apiRows.map(([method, path, desc]) => (
                    <div key={path} className="docs__api-row">
                      <span className="docs__api-method">{method}</span>
                      <code className="docs__api-path">{path}</code>
                      <span className="docs__api-desc">{desc}</span>
                    </div>
                  ))}
                </div>
              ) : null}
              {s.chips ? (
                <dl className="docs__chips">
                  {s.chips.map(([kind, label, meaning]) => (
                    <div key={kind}><dt><span className={`ev-chip ev-chip--${kind}`}>{label}</span></dt><dd>{meaning}</dd></div>
                  ))}
                </dl>
              ) : null}
              {s.after ? <p>{s.after}</p> : null}
            </section>
          ))}
        </div>
      </section>
    </div>,
    document.body,
  )
}
