import React, { useContext } from 'react'
import { RECIPE_ON, RecipeServiceContext } from '../lib/recipeAccess'
import { savedRisk, savedTrees } from '../lib/steps'
import FactCheckReport from './FactCheckReport'
import AntifraudPanel from './AntifraudPanel'
import RecipeReport from './RecipeReport'

// The reports of the skills an answer ran (backend modules/agent/skills.py), as cards under its
// text: the outcome in the title line, the full report a click away.
export function skillReports(message) {
  const out = []
  for (const part of message.parts || []) {
    if (part.kind !== 'steps') continue
    for (const c of part.calls) {
      if (['skill.factcheck', 'skill.antifraud', 'skill.recipe'].includes(c.tool) && c.data?.report) out.push({ id: c.id, tool: c.tool, report: c.data.report })
    }
  }
  return out
}

export default function SkillReports({ reports, onSeek }) {
  const recipeService = useContext(RecipeServiceContext)
  if (!reports.length) return null
  return (
    <div className="skill-reports">
      {reports.map(({ id, tool, report }) => {
        if (tool === 'skill.recipe') {
          const trees = savedTrees(report)
          const nodes = trees.reduce((n, t) => n + t.nodes.length, 0)
          const links = trees.reduce((n, t) => n + t.links.length, 0)
          return (
            <details key={id} className="skill-report" data-skill="recipe" open>
              <summary>
                <span className="skill-report__name">抄作业 · 最终节点图</span>
                <span className="skill-report__outcome">{nodes} 个节点 · {links} 条连线{report.unsure?.length ? ` · ${report.unsure.length} 处待确认` : ''}</span>
                <span className="skill-report__open">收起 / 展开</span>
              </summary>
              <div className="skill-report__body"><RecipeReport report={{ ...report, trees, job_id: RECIPE_ON && recipeService ? report.job_id : null }} onSeek={onSeek} /></div>
            </details>
          )
        }
        const science = tool === 'skill.factcheck'
        const s = report.summary || {}
        const outcome = science
          ? `${s.total ?? (report.claims || []).length} 条说法 · 错误 ${s.wrong ?? 0} · 部分正确 ${s.partial ?? 0}`
          : `风险${savedRisk(report)}`
        return (
          <details key={id} className="skill-report" data-skill={science ? 'factcheck' : 'antifraud'}>
            <summary>
              <span className="skill-report__name">{science ? '科普核查报告' : '反诈识别报告'}</span>
              <span className="skill-report__outcome">{outcome}</span>
              <span className="skill-report__open">查看完整报告</span>
            </summary>
            <div className="skill-report__body">
              {science
                ? <FactCheckReport embedded readOnly report={report} video={report.video} onSeek={onSeek} />
                : <AntifraudPanel report={report} videoTitle={report.video?.title} />}
            </div>
          </details>
        )
      })}
    </div>
  )
}
