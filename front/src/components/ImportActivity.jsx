import React from 'react'
import { linkPlatform, platformName } from '../lib/platforms'
import { hasSourceIssue, retryLabel, speechRetryable, uploadDetail } from '../lib/importProgress'
import { asrMessage } from '../lib/transcriptView'
import { screenStep, speechStep } from '../stages/AnalyzeHud'
import '../styles/terminal.css'
import '../styles/import-activity.css'

export function readStatus(source) {
  if (source.status === 'failed') return '解析未完成'
  if (source.status === 'resolving') return '解析链接'
  if (source.status === 'uploading') {
    if (source.waiting) return '网络断开，恢复后自动继续'
    if (source.upload >= 1) return '正在读取文件'
    return source.upload ? `正在上传 ${Math.floor(source.upload * 100)}%` : '正在上传'
  }
  if (source.status === 'done') return hasSourceIssue(source) ? '部分内容未完成' : '解析完成'
  if (source.detail) return source.detail
  if (!source.framesDone) return source.kind === 'images' ? '读取图片' : '读取关键帧'
  if (['running', 'pending'].includes(source.transcript?.status)) return '转写语音'
  if (['running', 'pending'].includes(source.screentext?.status)) return '识别画面文字'
  return '整理素材'
}

// What is being read, as the log of a terminal: a line for each video or link, how far it is, and what to do
// about the part that did not come through.
export default function ImportActivity({ sources, primaryId, onOpen, onShowAccounts, onRetry, publicDemo }) {
  return (
    <section className="import-activity term ink" aria-label="来源和解析进度">
      <ul className="term__log">
        {sources.map((source) => {
          const link = linkPlatform(source.url)
          const platform = source.platform ? platformName(source.platform) : link?.name
          const account = /元宝|视频号/.test(source.error || '') ? 'yuanbao' : source.platform || link?.id
          const speechError = speechRetryable(source.transcript) ? asrMessage(source.transcript, publicDemo) || '语音转写未完成' : ''
          const screenError = source.screentext?.status === 'failed' ? source.screentext.message || '画面文字识别未完成' : ''
          const error = [source.retryError || source.error, speechError, screenError].filter(Boolean).join(' · ')
          const speechNotice = !speechError && /已跳过|已回退|未能保存|补齐/.test(source.transcript?.message || '') ? source.transcript.message : ''
          const speech = speechError && !source.transcript.count ? '' : speechStep(source.transcript).value
          const screen = screenError ? '' : screenStep(source.screentext).value
          const stats = [
            source.status === 'uploading' && uploadDetail(source),
            source.total > 0 && `${source.kind === 'images' ? '图片' : '画面'} ${source.ok}/${source.total}${source.missing ? ` · 缺失 ${source.missing}` : ''}`,
            source.kind !== 'images' && speech && `语音 ${speech}`,
            screen && `画面文字 ${screen}`,
          ].filter(Boolean).join(' · ')
          const retry = retryLabel(source)
          const over = ['failed', 'done'].includes(source.status)
          const state = source.status === 'failed' || (over && hasSourceIssue(source)) ? 'failed' : over ? 'done' : 'now'
          // A share where something can be counted: the upload, then the frames. After that the cells just run.
          const share = source.status === 'uploading' ? source.upload : !source.framesDone && source.total > 0 ? source.ok / source.total : 0
          return (
            <li key={source.key || source.id || source.url || 'local'} className="import-activity__source" data-state={state} data-status={source.status}>
              <div className="import-activity__source-content">
                <strong title={source.title}>{source.title}</strong>
                {platform || stats ? <span className="import-activity__details">{[platform, stats].filter(Boolean).join(' · ')}</span> : null}
                {error ? <span className="import-activity__error" role="alert">{error}</span> : null}
                {speechNotice ? <span className="import-activity__details">{speechNotice}</span> : null}
                {source.error?.includes('「账号」') && onShowAccounts
                  ? <button type="button" className="term__word" onClick={(event) => onShowAccounts(account, event.currentTarget)}>去扫码登录</button> : null}
                {over ? null : <div className="term__bar" aria-hidden="true"><span style={share ? { width: `${Math.max(2, share * 100)}%` } : undefined} /></div>}
              </div>
              <div className="import-activity__side">
                <span className="import-activity__status" role="status">{readStatus(source)}</span>
                {onRetry && (retry || source.retrying)
                  ? <button type="button" className="term__word import-activity__retry" onClick={() => onRetry(source)}
                      disabled={source.retrying}>{source.retrying ? '正在重试…' : retry}</button> : null}
                {source.id && primaryId !== source.id && ['done', 'reading'].includes(source.status) && onOpen
                  ? <button type="button" className="term__word" onClick={() => onOpen(source.id)}>打开来源</button> : null}
              </div>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
