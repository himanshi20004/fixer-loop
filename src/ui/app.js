const PHASES = ['INIT', 'BASELINE_TEST', 'REPRODUCE', 'SPLIT', 'PROPOSE', 'VALIDATE', 'APPLY', 'TEST', 'EVALUATE', 'MERGE', 'PUBLISH', 'DONE'];

const tabSeeds = document.getElementById('tabSeeds');
const tabGithub = document.getElementById('tabGithub');
const seedsPanel = document.getElementById('seedsPanel');
const githubPanel = document.getElementById('githubPanel');
const seedGrid = document.getElementById('seedGrid');
const repoUrlInput = document.getElementById('repoUrlInput');
const loadBranchesBtn = document.getElementById('loadBranchesBtn');
const branchSelect = document.getElementById('branchSelect');
const repoMetaLabel = document.getElementById('repoMetaLabel');
const injectBugCheckbox = document.getElementById('injectBugCheckbox');
const issueInput = document.getElementById('issueInput');
const themeToggle = document.getElementById('themeToggle');
const runBtn = document.getElementById('runBtn');
const accessCodeInput = document.getElementById('accessCodeInput');
const configBadge = document.getElementById('configBadge');
const runSection = document.getElementById('runSection');
const runIdLabel = document.getElementById('runIdLabel');
const runSeedLabel = document.getElementById('runSeedLabel');
const statusBadge = document.getElementById('statusBadge');
const phaseBar = document.getElementById('phaseBar');
const iterLabel = document.getElementById('iterLabel');
const iterBar = document.getElementById('iterBar');
const tokenLabel = document.getElementById('tokenLabel');
const tokenBar = document.getElementById('tokenBar');
const timeline = document.getElementById('timeline');
const agentLedgerBox = document.getElementById('agentLedgerBox');
const agentLedgerBody = document.getElementById('agentLedgerBody');
const outcomeSection = document.getElementById('outcomeSection');

let mode = 'seeds'; // 'seeds' | 'github'
let selectedSeed = null;
let effectiveConfig = { maxIterations: 4, maxTokens: 25000, allowArbitraryRepos: true };
let activeSource = null;
let publishUrls = null;
let cumulativeTokens = 0;

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  themeToggle.textContent = theme === 'light' ? '🌙 Dark' : '☀ Light';
  try {
    localStorage.setItem('fixer-theme', theme);
  } catch { /* ignore */ }
}

themeToggle.addEventListener('click', () => {
  const current = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  applyTheme(current === 'light' ? 'dark' : 'light');
});

try {
  const savedTheme = localStorage.getItem('fixer-theme');
  if (savedTheme === 'light' || savedTheme === 'dark') {
    applyTheme(savedTheme);
  }
} catch { /* ignore */ }

function esc(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function updateRunButtonState() {
  if (mode === 'seeds') {
    runBtn.disabled = !selectedSeed;
  } else {
    runBtn.disabled = !repoUrlInput.value.trim();
  }
}

function setMode(nextMode) {
  mode = nextMode;
  tabSeeds.classList.toggle('active', mode === 'seeds');
  tabGithub.classList.toggle('active', mode === 'github');
  seedsPanel.classList.toggle('hidden', mode !== 'seeds');
  githubPanel.classList.toggle('hidden', mode !== 'github');
  updateRunButtonState();
}

tabSeeds.addEventListener('click', () => setMode('seeds'));
tabGithub.addEventListener('click', () => setMode('github'));
repoUrlInput.addEventListener('input', updateRunButtonState);

loadBranchesBtn.addEventListener('click', async () => {
  const repoUrl = repoUrlInput.value.trim();
  if (!repoUrl) return;
  loadBranchesBtn.disabled = true;
  repoMetaLabel.textContent = 'Loading branches...';

  try {
    const res = await fetch(`/api/repos/branches?repo=${encodeURIComponent(repoUrl)}`);
    const data = await res.json();
    if (!res.ok) {
      repoMetaLabel.textContent = data.error || 'Failed to load repository';
      branchSelect.disabled = true;
      return;
    }

    branchSelect.innerHTML = data.branches
      .map((b) => `<option value="${esc(b)}" ${b === data.defaultBranch ? 'selected' : ''}>${esc(b)}</option>`)
      .join('');
    branchSelect.disabled = false;
    repoMetaLabel.textContent = `${data.repo} · ${data.sizeKb} KB`;
  } catch (err) {
    repoMetaLabel.textContent = err instanceof Error ? err.message : 'Network error';
  } finally {
    loadBranchesBtn.disabled = false;
  }
});

function renderPhaseBar(currentPhase) {
  phaseBar.innerHTML = PHASES.map(
    (p) => `<span class="phase-pill ${p === currentPhase ? 'active' : ''}">${p}</span>`,
  ).join('');
}

function updateBudgets(iteration, tokensTotal) {
  const maxIter = effectiveConfig.maxIterations || 4;
  const maxTok = effectiveConfig.maxTokens || 25000;
  iterLabel.textContent = `${iteration} / ${maxIter}`;
  iterBar.style.width = `${Math.min(100, (iteration / maxIter) * 100)}%`;
  tokenLabel.textContent = `${tokensTotal} / ${maxTok}`;
  tokenBar.style.width = `${Math.min(100, (tokensTotal / maxTok) * 100)}%`;
}

function addTimelineItem(title, badgeText, badgeClass, detail = '', extraHtml = '', nested = false) {
  const div = document.createElement('div');
  div.className = nested ? 'timeline-item nested' : 'timeline-item';
  div.innerHTML = `
    <div class="row">
      <strong>${esc(title)}</strong>
      <span class="badge ${badgeClass}">${esc(badgeText)}</span>
    </div>
    ${detail ? `<div class="muted" style="margin-top:0.3rem">${esc(detail)}</div>` : ''}
    ${extraHtml}
  `;
  timeline.appendChild(div);
}

function renderAgentLedger(subAgents) {
  if (!Array.isArray(subAgents) || subAgents.length === 0) return;
  agentLedgerBox.classList.remove('hidden');
  agentLedgerBody.innerHTML = subAgents
    .map(
      (s) => `
      <tr>
        <td class="mono">${esc(s.id)}</td>
        <td class="mono">${esc((s.testFiles || []).join(', '))}</td>
        <td class="mono">${esc(s.tokensUsed)} / ${esc(s.budget)}</td>
        <td class="mono">~$${esc((s.estCostUsd ?? 0).toFixed(5))}</td>
        <td><span class="badge ${s.status === 'succeeded' ? 'ok' : 'err'}">${esc(s.status)}</span></td>
      </tr>
    `,
    )
    .join('');
}

function renderLogDetails(summaryLabel, outputTail, isDiff = false) {
  if (!outputTail) return '';
  const body = isDiff
    ? `<div class="diff-box" style="margin-top:0.4rem">${formatDiffHtml(outputTail)}</div>`
    : `<pre class="log-box">${esc(outputTail)}</pre>`;
  return `
    <details class="log-details">
      <summary>${esc(summaryLabel)}</summary>
      ${body}
    </details>
  `;
}

function formatDiffHtml(diffText) {
  return diffText
    .split('\n')
    .map((line) => {
      if (line.startsWith('+') && !line.startsWith('+++')) return `<span class="diff-add">${esc(line)}</span>`;
      if (line.startsWith('-') && !line.startsWith('---')) return `<span class="diff-del">${esc(line)}</span>`;
      if (line.startsWith('@@')) return `<span class="diff-hunk">${esc(line)}</span>`;
      return esc(line);
    })
    .join('\n');
}

function renderOutcome(status, outcome) {
  outcomeSection.classList.remove('hidden');

  if (status === 'succeeded') {
    if (outcome.kind === 'already_passing') {
      outcomeSection.innerHTML = `
        <div class="run-header">
          <h2>Outcome: No Fix Needed (All Baseline Tests Passed)</h2>
          <span class="badge ok">already_passing</span>
        </div>
        <p>All existing unit tests passed on the baseline run, so no code changes or LLM tokens were needed.</p>
      `;
      return;
    }

    const prLink =
      publishUrls?.prUrl
        ? `<a class="btn-primary" href="${esc(publishUrls.prUrl)}" target="_blank" rel="noopener">View GitHub PR</a>`
        : '';
    const patchBtn = publishUrls?.patchUrl
      ? `<a class="btn-secondary" href="${esc(publishUrls.patchUrl)}">Download fix.patch</a>`
      : '';
    const previewBtn = publishUrls?.previewUrl
      ? `<a class="btn-secondary" href="${esc(publishUrls.previewUrl)}">Download PR_PREVIEW.md</a>`
      : '';

    outcomeSection.innerHTML = `
      <div class="run-header">
        <h2>Outcome: Fixed</h2>
        <span class="badge ok">${esc(outcome.kind)}</span>
      </div>
      <p>Solved in <strong>${outcome.iterations}</strong> iteration(s) using <strong>${outcome.tokensUsed}</strong> tokens. Files changed: <code>${esc(outcome.filesChanged.join(', ') || 'none')}</code></p>
      ${outcome.unifiedDiff ? `<div class="diff-box">${formatDiffHtml(outcome.unifiedDiff)}</div>` : ''}
      <div class="actions">${prLink}${patchBtn}${previewBtn}</div>
    `;
    return;
  }

  const blocked = (outcome.blockedAttempts || [])
    .map((b) => `<li>Iteration ${b.iteration}: ${esc(b.rule)} (${esc(b.paths.join(', '))})</li>`)
    .join('');
  const tried = (outcome.whatWasTried || []).map((t) => `<li>${esc(t)}</li>`).join('');
  const remaining = (outcome.remainingFailures || []).map((f) => `<li>${esc(f)}</li>`).join('');

  outcomeSection.innerHTML = `
    <div class="run-header">
      <h2>Outcome: Gave Up</h2>
      <span class="badge err">${esc(outcome.reason)}</span>
    </div>
    <p><strong>${esc(outcome.summary)}</strong></p>
    <p class="muted">Suggestion: ${esc(outcome.suggestion)}</p>
    ${remaining ? `<h3>Remaining Failures</h3><ul>${remaining}</ul>` : ''}
    ${tried ? `<h3>What Was Tried</h3><ul>${tried}</ul>` : ''}
    ${blocked ? `<h3>Blocked Attempts</h3><ul>${blocked}</ul>` : ''}
  `;
}

async function init() {
  const [seedsRes, cfgRes] = await Promise.all([fetch('/api/seeds'), fetch('/api/config')]);
  const { seeds } = await seedsRes.json();
  effectiveConfig = await cfgRes.json();

  configBadge.textContent = `maxIter=${effectiveConfig.maxIterations} · maxTokens=${effectiveConfig.maxTokens} · ${effectiveConfig.model}`;
  if (effectiveConfig.allowArbitraryRepos === false) {
    tabGithub.classList.add('hidden');
  }

  seedGrid.innerHTML = seeds
    .map(
      (s) => `
      <div class="seed-card" data-seed="${esc(s.name)}">
        <div class="seed-title">
          <span>${esc(s.name)}</span>
          <span class="badge ${s.expected === 'fixable' ? 'ok' : 'warn'}">${esc(s.difficulty)}</span>
        </div>
        <div class="seed-desc">${esc(s.description)}</div>
      </div>
    `,
    )
    .join('');

  for (const card of seedGrid.querySelectorAll('.seed-card')) {
    card.addEventListener('click', () => {
      seedGrid.querySelectorAll('.seed-card').forEach((c) => c.classList.remove('selected'));
      card.classList.add('selected');
      selectedSeed = card.dataset.seed;
      updateRunButtonState();
    });
  }
}

runBtn.addEventListener('click', async () => {
  if (mode === 'seeds' && !selectedSeed) return;
  if (mode === 'github' && !repoUrlInput.value.trim()) return;

  if (activeSource) {
    activeSource.close();
    activeSource = null;
  }

  runBtn.disabled = true;
  publishUrls = null;
  cumulativeTokens = 0;
  timeline.innerHTML = '';
  agentLedgerBox.classList.add('hidden');
  agentLedgerBody.innerHTML = '';
  outcomeSection.classList.add('hidden');
  runSection.classList.remove('hidden');

  const issueVal = issueInput.value.trim() || undefined;
  const payload =
    mode === 'seeds'
      ? { seed: selectedSeed, issue: issueVal, accessCode: accessCodeInput.value || undefined }
      : {
          repoUrl: repoUrlInput.value.trim(),
          ref: branchSelect.disabled ? undefined : branchSelect.value || undefined,
          issue: issueVal,
          injectBug: injectBugCheckbox.checked,
          accessCode: accessCodeInput.value || undefined,
        };

  const res = await fetch('/api/runs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  const data = await res.json();
  if (!res.ok) {
    statusBadge.textContent = 'error';
    statusBadge.className = 'badge err';
    addTimelineItem('Failed to start run', `HTTP ${res.status}`, 'err', data.error);
    updateRunButtonState();
    return;
  }

  runIdLabel.textContent = `#${data.id}`;
  runSeedLabel.textContent =
    mode === 'seeds' ? `Seed: ${selectedSeed}` : `Repo: ${repoUrlInput.value.trim()}${payload.ref ? `@${payload.ref}` : ''}`;
  statusBadge.textContent = data.status;
  statusBadge.className = 'badge';
  renderPhaseBar('INIT');
  updateBudgets(0, 0);

  const es = new EventSource(`/api/runs/${data.id}/events`);
  activeSource = es;

  es.addEventListener('state', (e) => {
    const ev = JSON.parse(e.data);
    renderPhaseBar(ev.phase);
    statusBadge.textContent = ev.status;
    statusBadge.className = `badge ${ev.status === 'succeeded' ? 'ok' : ev.status === 'gave_up' ? 'err' : ''}`;
    updateBudgets(ev.iteration, Number(tokenLabel.textContent.split('/')[0].trim()) || 0);
  });

  es.addEventListener('workspace_ready', (e) => {
    const ev = JSON.parse(e.data);
    const shortSha = ev.commitSha ? ` @ ${ev.commitSha.slice(0, 7)}` : '';
    const origin =
      ev.source === 'github'
        ? `GitHub (${ev.seed}${ev.branch ? `#${ev.branch}` : ''}${shortSha})`
        : `Bundled seed (${ev.seed})`;
    const modeLabel = ev.injectBug ? 'demo: synthetic bug injection' : 'as-is';
    addTimelineItem('Workspace setup', ev.source, '', `${origin} · mode: ${modeLabel} · cmd: ${ev.command}`);
  });

  es.addEventListener('bug_injected', (e) => {
    const ev = JSON.parse(e.data);
    if (typeof ev.totalTokens === 'number') {
      updateBudgets(0, ev.totalTokens);
    }
    if (!ev.ok) {
      addTimelineItem('Synthetic bug injection', 'skipped', 'warn', ev.reason || 'Could not inject bug');
      return;
    }
    addTimelineItem(
      'Synthetic bug injected (Demo Mode)',
      `${ev.files?.join(', ') || 'source'}`,
      'warn',
      ev.rationale,
      renderLogDetails('View injected bug diff', ev.diff, true),
    );
  });

  es.addEventListener('baseline', (e) => {
    const { summary, command } = JSON.parse(e.data);
    const counts = summary.tests ? `${summary.tests.passed}/${summary.tests.total} passed` : '';
    const label = summary.passed ? 'passed' : summary.timedOut ? 'timed out' : `${summary.tests?.failed ?? '?'} failing`;
    const detailParts = [command ? `Command: ${command}` : '', counts, summary.failingNames.join(', ')].filter(Boolean);
    addTimelineItem(
      'Baseline test run',
      label,
      summary.passed ? 'ok' : 'warn',
      detailParts.join(' · '),
      renderLogDetails('View baseline test output', summary.outputTail),
    );
  });

  es.addEventListener('repro_result', (e) => {
    const ev = JSON.parse(e.data);
    const badge = ev.reproduced ? 'reproduced (failing)' : 'not reproduced';
    const detail = ev.path ? `Temp test: ${ev.path}` : (ev.reason || '');
    addTimelineItem('Issue reproduction', badge, ev.reproduced ? 'warn' : 'err', detail);
  });

  es.addEventListener('llm_response', (e) => {
    const ev = JSON.parse(e.data);
    if (ev.agentId) {
      cumulativeTokens += (ev.inputTokens || 0) + (ev.outputTokens || 0);
      updateBudgets(Number(iterLabel.textContent.split('/')[0].trim()) || 0, cumulativeTokens);
      addTimelineItem(
        `[Agent ${ev.agentId}] Iteration ${ev.iteration} · LLM`,
        `${(ev.inputTokens || 0) + (ev.outputTokens || 0)} tok`,
        '',
        ev.rationale,
        '',
        true,
      );
      return;
    }
    cumulativeTokens = Math.max(cumulativeTokens, ev.totalTokens || 0);
    updateBudgets(ev.iteration, cumulativeTokens);
    addTimelineItem(`Iteration ${ev.iteration} · LLM`, `${ev.inputTokens + ev.outputTokens} tok`, '', ev.rationale);
  });

  es.addEventListener('patch_rejected', (e) => {
    const ev = JSON.parse(e.data);
    const rules = ev.violations.map((v) => `${v.rule}${v.path ? ` (${v.path})` : ''}`).join(', ');
    const prefix = ev.agentId ? `[Agent ${ev.agentId}] ` : '';
    addTimelineItem(`${prefix}Iteration ${ev.iteration} · Patch rejected`, 'blocked', 'err', rules, '', Boolean(ev.agentId));
  });

  es.addEventListener('tests_result', (e) => {
    const { iteration, summary, command, agentId } = JSON.parse(e.data);
    const counts = summary.tests ? `${summary.tests.passed}/${summary.tests.total} passed` : '';
    const label = summary.passed ? 'all green' : summary.timedOut ? 'timeout' : `${summary.tests?.failed ?? '?'} failing`;
    const detailParts = [command ? `Command: ${command}` : '', counts, summary.failingNames.join(', ')].filter(Boolean);
    const prefix = agentId ? `[Agent ${agentId}] ` : '';
    addTimelineItem(
      `${prefix}Iteration ${iteration} · Tests`,
      label,
      summary.passed ? 'ok' : 'warn',
      detailParts.join(' · '),
      renderLogDetails('View test output', summary.outputTail),
      Boolean(agentId),
    );
  });

  es.addEventListener('reverted', (e) => {
    const ev = JSON.parse(e.data);
    const prefix = ev.agentId ? `[Agent ${ev.agentId}] ` : '';
    addTimelineItem(`${prefix}Reverted`, ev.reason || 'reverted', 'warn', '', '', Boolean(ev.agentId));
  });

  es.addEventListener('split_planned', (e) => {
    const ev = JSON.parse(e.data);
    const summary = (ev.groups || []).map((g) => `${g.id}: ${g.testFiles.join(', ')} (${g.budget} tok)`).join(' | ');
    addTimelineItem('Task split planned', `${(ev.groups || []).length} sub-agents`, '', summary);
  });

  es.addEventListener('split_skipped', (e) => {
    const ev = JSON.parse(e.data);
    addTimelineItem('Task split skipped', 'single-agent', 'warn', ev.reason);
  });

  es.addEventListener('subagent_started', (e) => {
    const ev = JSON.parse(e.data);
    addTimelineItem(
      `[Agent ${ev.agentId}] Started`,
      `${ev.budget} tok budget`,
      '',
      (ev.testFiles || []).join(', '),
      '',
      true,
    );
  });

  es.addEventListener('subagent_finished', (e) => {
    const ev = JSON.parse(e.data);
    const detail = [
      ev.filesChanged?.length ? `Changed: ${ev.filesChanged.join(', ')}` : 'No files merged',
      ev.reason || '',
    ].filter(Boolean).join(' · ');
    addTimelineItem(
      `[Agent ${ev.agentId}] Finished`,
      ev.status,
      ev.status === 'succeeded' ? 'ok' : 'err',
      detail,
      '',
      true,
    );
  });

  es.addEventListener('merge_result', (e) => {
    const ev = JSON.parse(e.data);
    addTimelineItem(
      'Post-merge full test suite',
      ev.passed ? 'all green' : `${ev.failing} failing`,
      ev.passed ? 'ok' : 'warn',
      ev.ok ? 'Merged changes verified against full suite' : 'Merge reverted',
    );
  });

  es.addEventListener('published', (e) => {
    publishUrls = JSON.parse(e.data);
  });

  es.addEventListener('run_finished', async (e) => {
    const { status, outcome } = JSON.parse(e.data);
    renderOutcome(status, outcome);
    try {
      const stateRes = await fetch(`/api/runs/${data.id}`);
      if (stateRes.ok) {
        const finalState = await stateRes.json();
        if (finalState.tokens?.total !== undefined) {
          updateBudgets(finalState.iteration ?? 0, finalState.tokens.total);
        }
        renderAgentLedger(finalState.subAgents);
      }
    } catch { /* ignore */ }
    es.close();
    activeSource = null;
    updateRunButtonState();
  });

  es.addEventListener('error', (e) => {
    if (e.data) {
      const ev = JSON.parse(e.data);
      addTimelineItem('Error', 'error', 'err', ev.message);
    }
  });
});

init();
