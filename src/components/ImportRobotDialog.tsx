import { useEffect, useState, useRef } from 'react'
import { Dialog } from './Dialog'
import { PartNotLoaded } from './ErrorBoundary'
import { FolderUp, FileCode, Upload, CheckCircle2, AlertCircle, Loader2, Download, RotateCcw, Link2 } from 'lucide-react'
import { collectDroppedFiles, importFailure, importRobotFiles, type ImportOptions, type XacroArg } from '../utils/robotImporter'
import { REPORT_KINDS, type ImportReport, type ReportKind } from '../utils/importReport'
import type { CheckFinding } from '../utils/modelChecker'
import type { GithubPlan } from '../utils/githubSource'
import { downloadText, fileStamp } from '../utils/download'
import { loadPart, PartLoadError } from '../utils/loadPart'
import type { RobotProfile } from '../config/robotRegistry'

// webkitdirectory picks a folder (Chrome, Edge, Firefox, Safari). @types/react types it only from 19.3.3; a spread attribute is not
// checked for unknown names, so this compiles with both. Keep the value a string: React drops a boolean on an attribute it does not know.
const FOLDER_PICKER = { webkitdirectory: '' }

interface ImportRobotDialogProps {
  isOpen: boolean
  onClose: () => void
  onImportSuccess?: (profile: RobotProfile) => void
  /** Files dropped on the 3D view: imported once when the dialog opens, so their report is shown here. */
  initialFiles?: File[] | null
  /** A shared link's `?model=` value: it only fills the GitHub field; nothing is downloaded until Look up is clicked. */
  initialGithub?: string | null
  /** Opened over the topic workbench: a reload would close a recording opened there. */
  inWorkbench?: boolean
}

const KIND_LABEL: Record<ReportKind, string> = {
  error: 'Problems',
  limit: 'Limits',
  unsupported: 'Not supported',
  approx: 'Approximated',
  substitution: 'Substituted',
  fix: 'Fixed',
}

/** What the last import left to show: its report, notes, model check and the xacro's arguments, whether it worked or not. */
interface Details {
  report: ImportReport | null
  notes: string[]
  mainFile?: string
  xacroArgs: XacroArg[]
  /** The model check of an import that worked; null when there is none. */
  findings: CheckFinding[] | null
}
const NO_DETAILS: Details = { report: null, notes: [], xacroArgs: [], findings: null }

/** The model check as text, for the downloaded report. */
const findingsText = (findings: CheckFinding[]): string[] =>
  findings.length
    ? findings.flatMap((f) => [
        `${f.severity === 'error' ? 'Error' : 'Warning'} (${f.code}): ${f.message}`,
        ...(f.where.length ? [`  where: ${f.where.join(', ')}`] : []),
        `  fix: ${f.fix}`,
      ])
    : ['No problems found.']

const LFS_PROBLEM = 'Stored in Git LFS, which ROCO does not download, so it is missing'
const LFS_HINT = 'Download the repository with Git LFS and import its folder.'
const LINK_PROBLEM = 'A symbolic link, which ROCO does not follow, so what it points to is missing'
const LINK_HINT = 'Link to the file it points to, or download the repository and import its folder.'
/** Files a GitHub import could not have: Git LFS pointers and symbolic links. */
type LeftOut = { lfs: string[]; links: string[] }
const NONE_LEFT: LeftOut = { lfs: [], links: [] }
const mb = (bytes: number) => (bytes / 2 ** 20).toFixed(1)

/** Shown in the error boxes: a part of ROCO that could not be loaded is kept as it is, for its reload button; any other error as its text. */
type Problem = string | PartLoadError
const problemOf = (e: unknown, fallback: string): Problem => (e instanceof PartLoadError ? e : e instanceof Error && e.message ? e.message : fallback)

export function ImportRobotDialog({ isOpen, onClose, onImportSuccess, initialFiles, initialGithub, inWorkbench }: ImportRobotDialogProps) {
  const [isDragging, setIsDragging] = useState(false)
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<Problem | null>(null)
  const [successProfile, setSuccessProfile] = useState<RobotProfile | null>(null)
  const [details, setDetails] = useState<Details>(NO_DETAILS)
  // the argument values typed into the form, by name; only these are sent again, so defaults that use other args follow them
  const [argEdits, setArgEdits] = useState<Record<string, string>>({})

  const folderInputRef = useRef<HTMLInputElement>(null)
  const filesInputRef = useRef<HTMLInputElement>(null)
  // the files of the last import and the argument values it was given, for "Import again"
  const lastFiles = useRef<File[]>([])
  const lastArgs = useRef<Record<string, string>>({})
  // the typed value of one argument; own properties only, since an argument may be named `constructor` or `toString`
  const edited = (name: string): string | undefined => (Object.hasOwn(argEdits, name) ? argEdits[name] : undefined)
  // the import function of the latest render, and the dropped files already imported (each drop is imported once)
  const processRef = useRef<((files: File[]) => Promise<void>) | null>(null)
  const importedDrop = useRef<File[] | null>(null)
  // a GitHub link: looked up (no mesh downloaded yet), then downloaded and imported on Fetch and import
  const [ghUrl, setGhUrl] = useState(initialGithub ?? '')
  const [ghBusy, setGhBusy] = useState<'look' | 'fetch' | null>(null)
  const [ghPlan, setGhPlan] = useState<GithubPlan | null>(null)
  const [ghError, setGhError] = useState<Problem | null>(null)
  const [ghProgress, setGhProgress] = useState<{ done: number; total: number } | null>(null)
  const [shareLink, setShareLink] = useState<{ url: string; copied: boolean } | null>(null)
  const ghAbort = useRef<AbortController | null>(null)
  // files a GitHub import could not have (Git LFS, symbolic links), for "Import again"
  const lastLeft = useRef<LeftOut>(NONE_LEFT)
  useEffect(() => () => ghAbort.current?.abort(), [])

  /**
   * `left`: files of a GitHub import left out, listed in the report: Git LFS pointers under Problems, symbolic links under
   * Not supported (a missing file they point to is already a problem of its own).
   */
  const handleProcessFiles = async (files: FileList | File[], options: ImportOptions = {}, left: LeftOut = NONE_LEFT) => {
    const list = Array.from(files)
    lastFiles.current = list
    lastLeft.current = left
    const addLeftOut = (r: ImportReport) => {
      left.lfs.forEach((where) => r.add('error', LFS_PROBLEM, { where, hint: LFS_HINT }))
      left.links.forEach((where) => r.add('unsupported', LINK_PROBLEM, { where, hint: LINK_HINT }))
    }
    lastArgs.current = options.xacroArgs ?? {}
    setError(null)
    setSuccessProfile(null)
    setDetails(NO_DETAILS)
    setArgEdits({})
    setIsLoading(true)

    try {
      const { profile, report, notes, mainFile, xacroArgs, findings } = await importRobotFiles(list, options)
      addLeftOut(report)
      setSuccessProfile(profile)
      setDetails({ report, notes, mainFile, xacroArgs, findings })
      setIsLoading(false)
      onImportSuccess?.(profile)
      // Close on a clean import; keep the dialog open so the user can read the report, the model check or change the xacro's arguments.
      if (report.items.length === 0 && notes.length === 0 && xacroArgs.length === 0 && findings.length === 0) {
        setTimeout(() => {
          onClose()
        }, 900)
      }
    } catch (err) {
      console.error('Import error:', err)
      // the browser refuses to read a chosen file again once it has changed, moved or been deleted on disk
      const gone = err instanceof DOMException && (err.name === 'NotReadableError' || err.name === 'NotFoundError')
      setError(
        gone
          ? 'A chosen file changed, moved or was deleted after it was chosen, so it could not be read. Choose the files again.'
          : problemOf(err, 'Failed to parse and import robot description.')
      )
      const failed = importFailure(err)
      if (failed) addLeftOut(failed.report)
      if (failed) setDetails({ report: failed.report, notes: [], mainFile: failed.mainFile, xacroArgs: failed.xacroArgs, findings: null })
      setIsLoading(false)
    }
  }

  useEffect(() => {
    processRef.current = handleProcessFiles
  })
  useEffect(() => {
    if (!isOpen || !initialFiles || importedDrop.current === initialFiles) return
    importedDrop.current = initialFiles
    void processRef.current?.(initialFiles)
  }, [isOpen, initialFiles])

  if (!isOpen) return null

  const importAgain = () => {
    const xacroArgs = { ...lastArgs.current, ...argEdits }
    void handleProcessFiles(lastFiles.current, { mainFile: details.mainFile, xacroArgs }, lastLeft.current)
  }

  /** A new GitHub step: the one before it (a look-up or a download) is stopped and its answer ignored. */
  const startGithub = () => {
    ghAbort.current?.abort()
    const c = new AbortController()
    ghAbort.current = c
    setGhError(null)
    setShareLink(null)
    return c
  }
  const githubFailed = (c: AbortController, e: unknown, fallback: string) => {
    if (c.signal.aborted) return
    console.error('GitHub import error:', e)
    setGhError(problemOf(e, fallback))
  }
  const lookUpGithub = async () => {
    const c = startGithub()
    setGhPlan(null)
    setGhBusy('look')
    try {
      const { lookUp } = await loadPart(() => import('../utils/githubSource'))
      const plan = await lookUp(ghUrl, c.signal)
      if (!c.signal.aborted) setGhPlan(plan)
    } catch (e) {
      githubFailed(c, e, 'The look-up failed.')
    } finally {
      if (ghAbort.current === c) setGhBusy(null)
    }
  }
  const fetchGithub = async () => {
    if (!ghPlan) return
    const c = startGithub()
    setGhBusy('fetch')
    setGhProgress(null)
    try {
      const { fetchPlan } = await loadPart(() => import('../utils/githubSource'))
      const got = await fetchPlan(ghPlan, c.signal, (done, total) => setGhProgress({ done, total }))
      if (c.signal.aborted) return
      setGhBusy(null)
      await handleProcessFiles(got.files, got.mainFile ? { mainFile: got.mainFile } : {}, { lfs: got.lfs, links: got.links })
    } catch (e) {
      githubFailed(c, e, 'The download failed.')
    } finally {
      if (ghAbort.current === c) setGhBusy(null)
    }
  }
  const copyGithubLink = async () => {
    if (!ghPlan) return
    const { sharedModel } = await import('../utils/githubSource')
    const url = `${location.origin}${location.pathname}?${new URLSearchParams({ model: sharedModel(ghPlan.owner, ghPlan.repo, ghPlan.sha, ghPlan.path) })}`
    let copied = false
    try {
      await navigator.clipboard.writeText(url)
      copied = true
    } catch {
      // no clipboard (an insecure page, or refused): the link is shown to copy by hand
    }
    setShareLink({ url, copied })
  }

  const downloadReport = () => {
    const head = [
      'ROCO import report',
      `Model: ${successProfile ? `${successProfile.name} (${successProfile.joints.length} joint${successProfile.joints.length === 1 ? '' : 's'})` : 'not imported'}`,
      ...(details.mainFile ? [`Main file: ${details.mainFile}`] : []),
      ...(error ? [`Error: ${typeof error === 'string' ? error : error.message}`] : []),
      ...details.xacroArgs.map((a) => `xacro arg ${a.name} = ${a.value ?? '(no value)'}`),
      '',
    ]
    const notes = details.notes.length ? ['', 'Notes:', ...details.notes, ''] : []
    const check = details.findings ? ['', 'Model check:', ...findingsText(details.findings), ''] : []
    downloadText(`roco_import_report_${fileStamp()}.txt`, head.join('\n') + '\n' + (details.report?.toText() ?? 'Nothing to report.\n') + notes.join('\n') + check.join('\n'))
  }

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault()
    setIsDragging(false)
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      await handleProcessFiles(await collectDroppedFiles(e.dataTransfer))
    }
  }

  const report = details.report
  const hasReport = (report?.items.length ?? 0) > 0 || details.notes.length > 0
  const findings = details.findings
  const hasFindings = (findings?.length ?? 0) > 0
  const downloadButton = (
    <button
      type="button"
      onClick={downloadReport}
      className="flex items-center gap-1.5 px-2.5 py-1.5 rounded bg-surface hover:bg-high border border-line-strong font-semibold text-ink"
    >
      <Download className="w-3.5 h-3.5" aria-hidden="true" />
      Download report
    </button>
  )
  const missingArgs = details.xacroArgs.filter((a) => a.value === undefined && !(edited(a.name) ?? '').length)

  return (
    <Dialog title="Import Custom Robot Model" onClose={onClose}>
      <div className="flex flex-col gap-4 text-ink">
        <p className="text-xs text-ink-soft leading-relaxed">
          Upload a robot description (<strong>.urdf</strong>, <strong>.xacro</strong>, MuJoCo{' '}
          <strong>.xml</strong> or Gazebo <strong>.sdf</strong>) along with its visual meshes (<strong>.stl</strong>, <strong>.dae</strong>,{' '}
          <strong>.obj</strong>, <strong>.glb</strong>), or one <strong>.zip</strong> of the robot folder, to see the
          model in 3D. Live data comes only from a ROCO bridge,
          which reads Unitree LowState, so another robot shows its model with no data.
        </p>

        {/* Drop Zone */}
        <div
          onDragOver={(e) => {
            e.preventDefault()
            setIsDragging(true)
          }}
          onDragLeave={(e) => {
            e.preventDefault()
            setIsDragging(false)
          }}
          onDrop={handleDrop}
          className={`border-2 border-dashed rounded-xl p-6 flex flex-col items-center justify-center gap-3 transition-colors ${
            isDragging
              ? 'border-accent bg-accent-soft/40 text-accent-ink'
              : 'border-line-strong bg-surface/60 hover:border-line-bold text-ink-muted'
          }`}
        >
          {isLoading ? (
            <div className="flex flex-col items-center gap-2 py-4">
              <Loader2 className="w-8 h-8 text-accent animate-spin" />
              <span className="text-sm font-semibold text-ink">
                Parsing kinematics &amp; building profile…
              </span>
            </div>
          ) : successProfile ? (
            <div className="flex flex-col items-center gap-2 py-4 text-ok">
              <CheckCircle2 className="w-8 h-8" />
              <span className="text-sm font-semibold text-ok-ink">
                Imported {successProfile.name} ({successProfile.joints.length} joint{successProfile.joints.length === 1 ? '' : 's'})!
              </span>
            </div>
          ) : (
            <>
              <Upload className={`w-8 h-8 ${isDragging ? 'text-accent' : 'text-ink-muted'}`} />
              <div className="text-center">
                <span className="text-sm font-semibold text-ink">
                  Drag and drop files or a folder here
                </span>
                <p className="text-xs text-ink-muted mt-0.5">
                  or choose an upload method below
                </p>
              </div>
            </>
          )}
        </div>

        {/* Error Alert */}
        {error && (
          <div className="flex items-start gap-2 p-3 rounded-lg bg-crit-soft/60 border border-crit-line/60 text-xs text-crit-ink">
            <AlertCircle className="w-4 h-4 text-crit shrink-0 mt-0.5" />
            {typeof error === 'string' ? <span className="flex-1 break-words min-w-0">{error}</span> : <PartNotLoaded text={error.message} inWorkbench={inWorkbench} />}
          </div>
        )}

        {/* The model check: masses, inertias, axes, limits and meshes a simulator would refuse (src/utils/modelChecker.ts) */}
        {!isLoading && findings && (
          <section aria-label="Model check" className="p-3 rounded-lg bg-raised border border-line-strong text-xs">
            <div className="flex items-center justify-between gap-2 mb-2">
              <h3 className="font-semibold text-ink">Model check</h3>
              {(hasFindings || hasReport) && downloadButton}
            </div>
            {!hasFindings ? (
              <p className="text-ink-soft">No problems found in masses, inertias, joint axes, joint limits or mesh scales.</p>
            ) : (
              <div tabIndex={0} role="group" aria-label="Model check findings" className="max-h-56 overflow-y-auto space-y-2 pr-1 rounded">
                {(['error', 'warning'] as const).map((severity) => {
                  const items = findings.filter((f) => f.severity === severity)
                  if (items.length === 0) return null
                  return (
                    <div key={severity}>
                      <h4 className={`font-semibold ${severity === 'error' ? 'text-crit-ink' : 'text-warn-ink'}`}>
                        {severity === 'error' ? 'Errors' : 'Warnings'} ({items.length})
                      </h4>
                      <ul className="list-disc pl-4 space-y-1 mt-0.5 text-ink-soft">
                        {items.map((f, i) => (
                          <li key={i} className="break-words">
                            <span className="text-ink">{f.message}</span>
                            {f.where.length > 0 && <span className="block font-mono text-[11px]">{f.where.join(', ')}</span>}
                            <span className="block">{f.fix}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )
                })}
              </div>
            )}
            {(report?.byKind('error').length ?? 0) > 0 && (
              <p className="mt-2 text-ink-soft">Missing files are listed under Problems in the import report below.</p>
            )}
          </section>
        )}

        {/* What the import fixed, approximated or could not use, grouped by kind */}
        {!isLoading && hasReport && (
          <section aria-label="Import report" className="p-3 rounded-lg bg-raised border border-line-strong text-xs">
            <div className="flex items-center justify-between gap-2 mb-2">
              <h3 className="font-semibold text-ink">Import report</h3>
              {!findings && downloadButton}
            </div>
            {/* focusable so the list scrolls from the keyboard when it is longer than its box */}
            <div tabIndex={0} role="group" aria-label="Report items" className="max-h-56 overflow-y-auto space-y-2 pr-1 rounded">
              {REPORT_KINDS.map((kind) => {
                const items = report?.byKind(kind) ?? []
                if (items.length === 0) return null
                return (
                  <div key={kind}>
                    <h4 className={`font-semibold ${kind === 'error' ? 'text-crit-ink' : kind === 'limit' ? 'text-warn-ink' : 'text-ink'}`}>
                      {KIND_LABEL[kind]} ({items.length})
                    </h4>
                    <ul className="list-disc pl-4 space-y-1 mt-0.5 text-ink-soft">
                      {items.map((item, i) => (
                        <li key={i} className="break-words">
                          <span className="text-ink">{item.message}</span>
                          {item.count > 1 && <span> ×{item.count}</span>}
                          {item.where.length > 0 && (
                            <span className="block font-mono text-[11px]">
                              {item.where.join(', ')}
                              {item.count > item.where.length ? ', …' : ''}
                            </span>
                          )}
                          {item.hint && <span className="block">{item.hint}</span>}
                        </li>
                      ))}
                    </ul>
                  </div>
                )
              })}
              {details.notes.length > 0 && (
                <div>
                  <h4 className="font-semibold text-ink">Notes</h4>
                  <ul className="list-disc pl-4 space-y-1 mt-0.5 text-ink-soft">
                    {details.notes.map((n, i) => (
                      <li key={i} className="break-words">{n}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </section>
        )}

        {/* The xacro's $(arg) values: change them and import the same files again */}
        {!isLoading && details.xacroArgs.length > 0 && (
          <form
            aria-label="Xacro arguments"
            className="p-3 rounded-lg bg-raised border border-line-strong text-xs flex flex-col gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              importAgain()
            }}
          >
            <h3 className="font-semibold text-ink">Xacro arguments</h3>
            {missingArgs.length > 0 && (
              <p className="text-warn-ink">
                {missingArgs.length === 1 ? 'One argument has' : `${missingArgs.length} arguments have`} no value: give{' '}
                {missingArgs.length === 1 ? 'it' : 'them'} one and import again.
              </p>
            )}
            <div className="max-h-48 overflow-y-auto flex flex-col gap-1.5 pr-1">
              {details.xacroArgs.map((a, i) => {
                const id = `xacro-arg-${i}`
                const missing = a.value === undefined
                return (
                  <div key={a.name} className="flex items-center gap-2 min-w-0">
                    <label htmlFor={id} className="w-2/5 shrink-0 font-mono text-ink truncate" title={a.name}>
                      {a.name}
                      {missing && <span className="text-warn-ink"> (needed)</span>}
                    </label>
                    <input
                      id={id}
                      type="text"
                      value={edited(a.name) ?? a.value ?? ''}
                      placeholder={missing ? 'no value' : undefined}
                      aria-invalid={missing && !(edited(a.name) ?? '').length ? true : undefined}
                      onChange={(e) => setArgEdits((m) => ({ ...m, [a.name]: e.target.value }))}
                      className="flex-1 min-w-0 px-2 py-1 rounded bg-surface border border-line-strong text-ink font-mono"
                    />
                  </div>
                )
              })}
            </div>
            <button
              type="submit"
              className="self-start flex items-center gap-1.5 px-2.5 py-1.5 rounded bg-surface hover:bg-high border border-line-strong font-semibold text-ink"
            >
              <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
              Import again with these values
            </button>
          </form>
        )}

        {!isLoading && successProfile && (hasReport || hasFindings || details.xacroArgs.length > 0) && (
          <button
            type="button"
            onClick={onClose}
            className="self-start px-3 py-1.5 rounded bg-accent-solid hover:bg-accent-solid/85 text-on-accent font-semibold text-xs"
          >
            Done
          </button>
        )}

        {/* Action Buttons */}
        <div className="flex items-center gap-3 pt-1">
          {/* Hidden inputs */}
          <input
            ref={folderInputRef}
            type="file"
            {...FOLDER_PICKER}
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) {
                handleProcessFiles(e.target.files)
              }
            }}
          />
          <input
            ref={filesInputRef}
            type="file"
            multiple
            accept=".zip,.urdf,.xacro,.xml,.sdf,.config,.stl,.dae,.obj,.glb,.gltf"
            className="hidden"
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) {
                handleProcessFiles(e.target.files)
              }
            }}
          />

          <button
            type="button"
            disabled={isLoading || ghBusy === 'fetch'}
            onClick={() => folderInputRef.current?.click()}
            className="flex-1 flex items-center justify-center gap-2 px-3 py-2 rounded-lg bg-raised hover:bg-high border border-line-strong text-xs font-semibold text-ink transition-colors disabled:opacity-50 cursor-pointer"
          >
            <FolderUp className="w-4 h-4 text-accent" />
            Select Robot Folder
          </button>

          <button
            type="button"
            disabled={isLoading || ghBusy === 'fetch'}
            onClick={() => filesInputRef.current?.click()}
            className="flex-1 flex items-center justify-center gap-2 px-3 py-2 rounded-lg bg-accent-solid hover:bg-accent-solid/85 text-xs font-semibold text-on-accent transition-colors disabled:opacity-50 cursor-pointer"
          >
            <FileCode className="w-4 h-4" />
            Select Model Files
          </button>
        </div>

        {/* A public GitHub repository: look the link up, see what it would download, then download and import it */}
        <form
          aria-label="Import from GitHub"
          className="flex flex-col gap-2 pt-3 border-t border-line-strong"
          onSubmit={(e) => {
            e.preventDefault()
            void lookUpGithub()
          }}
        >
          <label htmlFor="gh-link" className="text-xs font-semibold text-ink">
            Import from GitHub
          </label>
          <div className="flex items-center gap-2 min-w-0">
            <input
              id="gh-link"
              type="text"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              value={ghUrl}
              // a download already confirmed on the card keeps its link
              readOnly={ghBusy === 'fetch'}
              onChange={(e) => {
                setGhUrl(e.target.value)
                setGhPlan(null)
                setGhError(null)
                // a look-up of the link before this edit is stopped, so its card never shows under the new link
                if (ghBusy === 'look') {
                  ghAbort.current?.abort()
                  setGhBusy(null)
                }
              }}
              placeholder="https://github.com/owner/repo/blob/main/urdf/robot.urdf"
              aria-describedby="gh-help"
              className="flex-1 min-w-0 px-2 py-1.5 rounded bg-surface border border-line-strong text-ink font-mono text-xs"
            />
            <button
              type="submit"
              disabled={isLoading || ghBusy !== null || ghUrl.trim() === ''}
              className="shrink-0 px-3 py-1.5 rounded bg-raised hover:bg-high border border-line-strong text-xs font-semibold text-ink disabled:opacity-50"
            >
              Look up
            </button>
          </div>
          <p id="gh-help" className="text-[11px] text-ink-muted">
            A link to a robot file or folder in a public repository. ROCO shows what it would download before downloading it.
          </p>
          <div aria-live="polite" className="text-xs">
            {ghBusy === 'look' && <p className="text-ink-soft">Looking up the link…</p>}
            {ghBusy === 'fetch' && <p className="text-ink-soft">Downloading{ghProgress ? ` ${ghProgress.done} of ${ghProgress.total} files` : ''}…</p>}
            {typeof ghError === 'string' && (
              <div className="flex items-start gap-2 p-3 rounded-lg bg-crit-soft/60 border border-crit-line/60 text-crit-ink">
                <AlertCircle className="w-4 h-4 text-crit shrink-0 mt-0.5" aria-hidden="true" />
                <span className="flex-1 break-words min-w-0">{ghError}</span>
              </div>
            )}
          </div>
          {/* outside the polite region above: its message is an alert of its own */}
          {ghError instanceof PartLoadError && (
            <div className="flex items-start gap-2 p-3 rounded-lg bg-crit-soft/60 border border-crit-line/60 text-xs text-crit-ink">
              <AlertCircle className="w-4 h-4 text-crit shrink-0 mt-0.5" aria-hidden="true" />
              <PartNotLoaded text={ghError.message} inWorkbench={inWorkbench} />
            </div>
          )}
          {ghPlan && (
            <section aria-label="GitHub files" className="p-3 rounded-lg bg-raised border border-line-strong text-xs flex flex-col gap-2">
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5">
                <dt className="text-ink-muted">Repository</dt>
                <dd className="font-mono text-ink break-all">{ghPlan.owner}/{ghPlan.repo}</dd>
                <dt className="text-ink-muted">Commit</dt>
                <dd className="font-mono text-ink">{ghPlan.sha.slice(0, 7)}</dd>
                <dt className="text-ink-muted">{ghPlan.isFile ? 'File' : 'Folder'}</dt>
                <dd className="font-mono text-ink break-all">{ghPlan.path || '(top of the repository)'}</dd>
                <dt className="text-ink-muted">Download</dt>
                <dd className="text-ink">
                  {ghPlan.files.length} file{ghPlan.files.length === 1 ? '' : 's'}, {mb(ghPlan.bytes)} MB
                </dd>
              </dl>
              {ghPlan.lfs.length > 0 && (
                <p className="text-warn-ink break-words">
                  {ghPlan.lfs.length === 1 ? 'One file is' : `${ghPlan.lfs.length} files are`} stored in Git LFS and will be missing:{' '}
                  <span className="font-mono">{ghPlan.lfs.slice(0, 3).join(', ')}{ghPlan.lfs.length > 3 ? ', …' : ''}</span>
                </p>
              )}
              {ghPlan.links.length > 0 && (
                <p className="text-warn-ink break-words">
                  {ghPlan.links.length === 1 ? 'One file is a symbolic link' : `${ghPlan.links.length} files are symbolic links`}, which ROCO does not follow, so what{' '}
                  {ghPlan.links.length === 1 ? 'it points' : 'they point'} to will be missing:{' '}
                  <span className="font-mono">{ghPlan.links.slice(0, 3).join(', ')}{ghPlan.links.length > 3 ? ', …' : ''}</span>
                </p>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={isLoading || ghBusy !== null}
                  onClick={() => void fetchGithub()}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded bg-accent-solid hover:bg-accent-solid/85 text-on-accent font-semibold disabled:opacity-50"
                >
                  <Download className="w-3.5 h-3.5" aria-hidden="true" />
                  Fetch and import
                </button>
                <button
                  type="button"
                  onClick={() => void copyGithubLink()}
                  className="flex items-center gap-1.5 px-2.5 py-1.5 rounded bg-surface hover:bg-high border border-line-strong font-semibold text-ink"
                >
                  <Link2 className="w-3.5 h-3.5" aria-hidden="true" />
                  Copy link
                </button>
              </div>
              {shareLink && (
                <div className="flex flex-col gap-1">
                  <p className="text-ink-soft" role="status">
                    {shareLink.copied ? 'Link copied.' : 'Copy this link:'} Opening it fills this field; nothing is downloaded until Look up.
                  </p>
                  <input
                    readOnly
                    aria-label="Link to this model"
                    value={shareLink.url}
                    onFocus={(e) => e.currentTarget.select()}
                    className="w-full min-w-0 px-2 py-1 rounded bg-surface border border-line-strong text-ink font-mono text-[11px]"
                  />
                </div>
              )}
            </section>
          )}
        </form>
      </div>
    </Dialog>
  )
}
