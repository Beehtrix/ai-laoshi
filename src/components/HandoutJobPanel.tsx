import type { HandoutJobKind, HandoutJobStatus, HandoutStageStatus } from '../lib/types';
import { useXunye } from '../state/XunyeContext';

const STATUS_LABEL: Record<HandoutJobStatus, string> = {
  queued: '排队中',
  running: '生成中',
  cancelled: '已取消 · 临时副本保留',
  failed: '失败 · 临时副本保留',
  completed: '已完成',
};

const STAGE_LABEL: Record<HandoutStageStatus, string> = {
  pending: '待处理',
  running: '进行中',
  done: '已完成',
  failed: '失败',
};

// 每份任务按真实阶段显示进度；可取消、续做、删除临时副本
export function HandoutJobPanel({ kind }: { kind: HandoutJobKind }) {
  const {
    handoutJobs,
    handoutTempCopies,
    cancelHandoutJob,
    resumeHandoutJob,
    deleteHandoutTempCopy,
  } = useXunye();
  const jobs = handoutJobs.filter((job) => job.kind === kind);
  if (jobs.length === 0) return null;

  return (
    <section className="handout-jobs" aria-label="阶段任务进度" data-handout-jobs={kind}>
      {jobs.map((job) => {
        const temp = handoutTempCopies.find((item) => item.id === job.tempCopyId);
        const doneCount = job.stages.filter((stage) => stage.status === 'done').length;
        const runningStage = job.stages.find((stage) => stage.status === 'running');
        const busy = job.status === 'running' || job.status === 'queued';
        const canResume = !busy && Boolean(temp) && (job.status === 'cancelled' || job.status === 'failed');
        return (
          <article
            key={job.id}
            className={`handout-job is-${job.status}`}
            data-handout-job={job.id}
            data-job-kind={job.kind}
            data-job-status={job.status}
          >
            <div className="handout-job-head">
              <div>
                <h3 className="t-panel">{job.title}</h3>
                <p className="t-meta">
                  阶段 <span className="mono">{doneCount}/{job.stages.length}</span>
                  {runningStage ? ` · 当前：${runningStage.label}` : ''}
                  {temp ? ' · 临时副本已保留' : ''}
                </p>
              </div>
              <span
                className={
                  job.status === 'failed'
                    ? 'tag tag-weak'
                    : job.status === 'cancelled'
                      ? 'tag tag-mark'
                      : 'tag tag-sunken'
                }
              >
                {STATUS_LABEL[job.status]}
              </span>
            </div>
            <div
              className="handout-progress"
              role="progressbar"
              aria-label={`${job.title} 阶段进度`}
              aria-valuemin={0}
              aria-valuemax={job.stages.length}
              aria-valuenow={doneCount}
              aria-valuetext={`已完成 ${doneCount} / ${job.stages.length} 阶段`}
            >
              <div
                className="handout-progress-fill"
                style={{ width: `${Math.round((doneCount / job.stages.length) * 100)}%` }}
              />
            </div>
            <ol className="handout-stages">
              {job.stages.map((stage, index) => (
                <li
                  key={stage.stage}
                  className={`handout-stage is-${stage.status}`}
                  data-stage={stage.stage}
                  data-stage-status={stage.status}
                >
                  <span className="mono handout-stage-index">{String(index + 1).padStart(2, '0')}</span>
                  <span className="handout-stage-name">{stage.label}</span>
                  <span
                    className={
                      stage.status === 'failed'
                        ? 'tag tag-weak'
                        : stage.status === 'done'
                          ? 'tag tag-sunken'
                          : stage.status === 'running'
                            ? 'tag tag-accent'
                            : 'tag tag-sunken'
                    }
                  >
                    {STAGE_LABEL[stage.status]}
                  </span>
                  {stage.detail && <span className="t-meta handout-stage-detail">{stage.detail}</span>}
                </li>
              ))}
            </ol>
            {job.error && (
              <p className="t-small handout-job-error" role="status">
                {job.error}
              </p>
            )}
            <div className="handout-job-actions">
              {busy && (
                <button
                  type="button"
                  className="btn btn-sm"
                  data-handout-job-cancel={job.id}
                  onClick={() => cancelHandoutJob(job.id)}
                >
                  取消
                </button>
              )}
              {canResume && (
                <>
                  <button
                    type="button"
                    className="btn btn-sm"
                    data-handout-job-resume={job.id}
                    onClick={() => resumeHandoutJob(job.id)}
                  >
                    续做
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    data-handout-job-delete-temp={job.id}
                    onClick={() => deleteHandoutTempCopy(job.id)}
                  >
                    删除临时副本
                  </button>
                </>
              )}
              {!busy && !temp && (
                <span className="t-meta">临时副本已删除；请重新新建。</span>
              )}
            </div>
          </article>
        );
      })}
    </section>
  );
}
