import React from 'react'
import { useEscape } from '../lib/useEscape'
import { useWindowMotion } from '../lib/window-motion'
import { createPortal } from 'react-dom'
import { IconBook, IconClose } from './Icons'
import { BRAND } from '../config/workspace'
import '../styles/guide.css'

// 文档: what 帧寻 does, how to use it, how to read its evidence, and the web demo's allowances.

const SECTIONS = [
  {
    title: '帧寻是什么',
    body: [
      `帧寻（${BRAND.englishName}）是一个视频与图文理解助手。它把视频拆成关键帧，转写语音，识别画面上的文字，再根据这些内容回答你的问题。`,
      '最擅长的是软件教程：哪一步点了什么按钮、为什么这么设置、跟着做卡在哪里。知识讲解和生活类视频也可以问。',
    ],
  },
  {
    title: '三步上手',
    list: [
      '导入：粘贴 B 站链接，或上传本地视频 / 图片，点「开始解析」。视频会并行抽取关键帧和转写语音。',
      '提问：在对话框里直接问。可以先点推荐问题；也可以在时间轴上选几帧，只针对这几帧提问。',
      '回看：回答里的证据标签可以点，点了就跳到原片那一刻；上传的视频还能慢放某一段。',
    ],
  },
  {
    title: '证据标签怎么看',
    chips: [
      ['frame', '画面 00:56', '原片画面，看得到的操作和界面'],
      ['speech', '原声 00:54', '视频里说的话（语音转写）'],
      ['screentext', '画面文字 00:55', '画面上出现的字（文字识别）'],
      ['source', '资料 · 链接', '视频之外查到的资料'],
      ['knowledge', '知识', '模型自己的知识，不是视频里讲的，没有联网核实'],
      ['inference', '推断', '没有直接证据，是推出来的判断'],
    ],
    after: '每个标签的时间都会自动核对：对不上视频内容的会变灰，提醒你不要直接相信。',
  },
  {
    title: '账号与用量（网页版）',
    list: [
      '正式账号默认同步新导入的题库，可在导入前关闭。已有题库可在「我的题库」点「同步到账号」。手机登录同一站点和账号，进入「学习练习 → 我的题库」即可打开。',
      '同步包含题目、答案、解析、关联题图和知识点。原文件、作答、草稿和错题仅存本机。清理网站数据前，请先导出未同步的题库。',
      '「归纳知识点」会自动分批处理整套可练题，每批最多 30 题，使用一次提问额度。暂停或额度用完后，可在原浏览器点「继续归纳」。完整图谱随已同步的题库更新。',
      '导入视频、提问和使用学习 AI 需要登录。可以用用户名注册，也可以用 GitHub 登录。',
      '点击右上角的账号名，可查看今天提问、解析链接和上传文件的次数。',
      '不想注册可以点「游客体验」。游客记录只保存在当前浏览器里，退出后就找不回了。',
      '登录后，在其他电脑或手机上登录同一个账号，历史会话都在。',
    ],
  },
  {
    title: '支持的来源',
    list: [
      '网页版：B 站、抖音、小红书、快手、微博、视频号等平台的链接，以及本地上传的视频和图片。',
      '视频号链接需要先在「平台账号」里扫码绑定腾讯元宝（用微信扫）。小红书、抖音、快手等不用登录就能解析。',
    ],
  },
  {
    title: '数据与隐私',
    list: [
      '你导入的视频和对话只有你自己能看到，其他账号打不开。',
      '上传的视频保存在云存储中，供回看使用；在会话里可以随时删除原视频或整个会话，删除后一并清除。',
      'B 站视频不会下载保存，回看时直接从 B 站读取。',
      '「平台账号」里可以扫码绑定你自己的 B 站、腾讯元宝账号：登录凭证加密保存，只用来解析你自己导入的视频，其他人用不到，随时可以解除绑定。',
    ],
  },
]

export default function DocsDialog({ entranceOrigin, onClose, onGuide }) {
  useEscape(onClose)
  const panel = useWindowMotion(entranceOrigin)
  return createPortal(
    <div className="overlay guide-overlay" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <section ref={panel} className="docs" role="dialog" aria-modal="true" aria-label="使用文档">
        <header className="docs__head">
          <strong><IconBook size={14} /> 使用文档</strong>
          <div className="docs__actions">
            {onGuide ? <button type="button" className="btn btn--ghost" onClick={onGuide}>重新看新手引导</button> : null}
            <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭"><IconClose size={14} /></button>
          </div>
        </header>
        <div className="docs__body">
          {SECTIONS.map((s) => (
            <section key={s.title} className="docs__section">
              <h2>{s.title}</h2>
              {s.body?.map((p) => <p key={p}>{p}</p>)}
              {s.list ? <ol>{s.list.map((li) => <li key={li}>{li}</li>)}</ol> : null}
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
