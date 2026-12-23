// Sections of the settings page: which section and subsection each schema key belongs to, and the search over them.
// Pure helpers, no DOM, so they are tested on their own (test/setsections.test.js). The section and subsection names
// are in i18n.js as sect.<id> and sub.<id>.
const SetSections = (() => {
  const SECTIONS = [
    { id: 'general', subs: [null] },
    { id: 'models', subs: ['roles', 'server', 'context', 'sampling', 'thinking', 'cloud'] },
    { id: 'quality', subs: ['review', 'code', 'accept', 'swarm'] },
    { id: 'perms', subs: ['files', 'commands', 'computer'] },
    { id: 'network', subs: [null, 'web'] },
    { id: 'browser', subs: [null] },
    { id: 'voice', subs: [null] },
    { id: 'memory', subs: [null] },
    { id: 'skills', subs: [null] },
    { id: 'limits', subs: ['tasklimits', 'gpu', 'session'] },
    { id: 'advanced', subs: [null] },
  ];

  // key -> [section id, subsection id or null]; order inside a section is the order of this table.
  const TABLE = [
    // 1. general
    ['planOnly', 'general', null],
    ['confirmToolCalls', 'general', null],
    ['saveChatHistory', 'general', null],
    ['historyRetentionDays', 'general', null],
    ['maxPromptChars', 'general', null],
    // 2. models
    ['managerModel', 'models', 'roles'],
    ['coderModel', 'models', 'roles'],
    ['agentModel', 'models', 'roles'],
    ['visionModel', 'models', 'roles'],
    ['agentFallbackModel', 'models', 'roles'],
    ['decisionModel', 'models', 'roles'],
    ['operatorModel', 'models', 'roles'],
    ['generalModel', 'models', 'roles'],
    ['reviewerModel', 'models', 'roles'],
    ['llamaServerCommand', 'models', 'server'],
    ['llamaServerUrl', 'models', 'server'],
    ['keepAlive', 'models', 'server'],
    ['prewarmModels', 'models', 'server'],
    ['strataAutoStart', 'models', 'server'],
    ['strataLaunchCmd', 'models', 'server'],
    ['strataStartTimeoutSec', 'models', 'server'],
    ['strataStopCmd', 'models', 'server'],
    ['contextTokens', 'models', 'context'],
    ['llamaContextTokens', 'models', 'context'],
    ['adaptiveContext', 'models', 'context'],
    ['minContextTokens', 'models', 'context'],
    ['maxAnswerTokens', 'models', 'context'],
    ['inlineInputChars', 'models', 'context'],
    ['projectMapEnabled', 'models', 'context'],
    ['projectMapBudgetTokens', 'models', 'context'],
    ['workerTemperature', 'models', 'sampling'],
    ['workerTopP', 'models', 'sampling'],
    ['workerTopK', 'models', 'sampling'],
    ['agentTemperature', 'models', 'sampling'],
    ['agentTopP', 'models', 'sampling'],
    ['agentTopK', 'models', 'sampling'],
    ['workerThinking', 'models', 'thinking'],
    ['workerReasoningBudget', 'models', 'thinking'],
    ['agentThinking', 'models', 'thinking'],
    ['agentReasoningBudget', 'models', 'thinking'],
    ['planReasoningBudget', 'models', 'thinking'],
    ['agentSpecReasoningBudget', 'models', 'thinking'],
    ['cloudEnabled', 'models', 'cloud'],
    ['cloudBaseUrl', 'models', 'cloud'],
    // 3. quality
    ['reviewEnabled', 'quality', 'review'],
    ['criticEnabled', 'quality', 'review'],
    ['autoRefine', 'quality', 'review'],
    ['agentSecondReview', 'quality', 'review'],
    ['agentStrictReview', 'quality', 'review'],
    ['agentSelfReview', 'quality', 'review'],
    ['agentReviewParallel', 'quality', 'review'],
    ['agentReviewerOnCpu', 'quality', 'review'],
    ['agentSkillChecklists', 'quality', 'review'],
    ['splitCodeTasks', 'quality', 'code'],
    ['coderMatrix', 'quality', 'code'],
    ['coderSelfTests', 'quality', 'code'],
    ['coderCandidates', 'quality', 'code'],
    ['edgeTests', 'quality', 'code'],
    ['edgeTestsMax', 'quality', 'code'],
    ['edgeFixRounds', 'quality', 'code'],
    ['arbitrateTests', 'quality', 'code'],
    ['maxFixAttempts', 'quality', 'code'],
    ['planRequireMatrix', 'quality', 'code'],
    ['agentDiffCheck', 'quality', 'code'],
    ['agentAcceptance', 'quality', 'accept'],
    ['agentAcceptMax', 'quality', 'accept'],
    ['agentAcceptEvidence', 'quality', 'accept'],
    ['agentAudit', 'quality', 'accept'],
    ['agentAuditMaxTokens', 'quality', 'accept'],
    ['agentAuditReasoningBudget', 'quality', 'accept'],
    ['agentAuditRounds', 'quality', 'accept'],
    ['agentAuditMaxItems', 'quality', 'accept'],
    ['agentAuditFacts', 'quality', 'accept'],
    ['agentDeleteTool', 'quality', 'accept'],
    ['agentRepeatGuard', 'quality', 'accept'],
    ['agentStopTests', 'quality', 'accept'],
    ['agentStopTestSteps', 'quality', 'accept'],
    ['agentSecondTry', 'quality', 'accept'],
    ['agentAuditNeedsEvidence', 'quality', 'accept'],
    ['agentProjectMemory', 'quality', 'accept'],
    ['agentStableTail', 'quality', 'accept'],
    ['agentUnstick', 'quality', 'accept'],
    ['agentClaimsCheck', 'quality', 'accept'],
    ['agentLessonsMax', 'quality', 'accept'],
    ['agentConsumersCheck', 'quality', 'accept'],
    ['agentGate', 'quality', 'accept'],
    ['agentGateRounds', 'quality', 'accept'],
    ['agentDisputeMax', 'quality', 'accept'],
    ['agentGateBehaviour', 'quality', 'accept'],
    ['agentBestState', 'quality', 'accept'],
    ['agentThinkOnEdit', 'quality', 'accept'],
    ['agentSubstitute', 'quality', 'accept'],
    ['agentPlanMaxConsecutive', 'quality', 'accept'],
    // quality: the swarm
    ['swarmEnabled', 'quality', 'swarm'],
    ['swarmMaxRounds', 'quality', 'swarm'],
    ['swarmMaxMinutes', 'quality', 'swarm'],
    ['swarmCardMaxMinutes', 'quality', 'swarm'],
    ['swarmBriefReasoningBudget', 'quality', 'swarm'],
    ['swarmScout', 'quality', 'swarm'],
    ['swarmChecker', 'quality', 'swarm'],
    ['swarmSandbox', 'quality', 'swarm'],
    ['checkerBudgetTokens', 'quality', 'swarm'],
    // 4. perms
    ['allowFileRead', 'perms', 'files'],
    ['allowFileWrite', 'perms', 'files'],
    ['workspaceFolder', 'perms', 'files'],
    ['allowedFolders', 'perms', 'files'],
    ['allowWorkspaceEdit', 'perms', 'files'],
    ['confirmWorkspaceEdits', 'perms', 'files'],
    ['agentOrigStore', 'perms', 'files'],
    ['agentOrigMaxFiles', 'perms', 'files'],
    ['agentOrigMaxMB', 'perms', 'files'],
    ['allowWorkspaceCommand', 'perms', 'commands'],
    ['workspaceTestCommand', 'perms', 'commands'],
    ['allowShell', 'perms', 'commands'],
    ['wsRunAllowlist', 'perms', 'commands'],
    ['wsRunTimeoutSec', 'perms', 'commands'],
    ['allowTestRun', 'perms', 'commands'],
    ['allowDataRun', 'perms', 'commands'],
    ['testTimeoutSec', 'perms', 'commands'],
    ['agentNodeTool', 'perms', 'commands'],
    ['agentNodeTimeoutSec', 'perms', 'commands'],
    ['agentNodeMaxRuns', 'perms', 'commands'],
    ['agentMetricsTool', 'perms', 'commands'],
    ['allowComputerActions', 'perms', 'computer'],
    ['confirmActions', 'perms', 'computer'],
    // 5. network
    ['localOnly', 'network', null],
    ['allowedHosts', 'network', null],
    ['blockPageNetwork', 'network', null],
    ['secretScan', 'network', null],
    ['secretAction', 'network', null],
    ['redactLogs', 'network', null],
    ['webSearchEnabled', 'network', 'web'],
    ['searchEngine', 'network', 'web'],
    ['blockedDomains', 'network', 'web'],
    ['maxPagesPerResearch', 'network', 'web'],
    // 6. browser
    ['browserEnabled', 'browser', null],
    ['browserCabinet', 'browser', null],
    ['browserChromePath', 'browser', null],
    ['browserMaxTurns', 'browser', null],
    ['browserMaxActions', 'browser', null],
    ['browserMaxMinutes', 'browser', null],
    // 7. voice
    ['voiceEnabled', 'voice', null],
    ['voiceSttModel', 'voice', null],
    // 8. memory
    ['memoryEnabled', 'memory', null],
    ['semanticMemory', 'memory', null],
    ['embeddingModel', 'memory', null],
    ['embeddingsOnCpu', 'memory', null],
    ['currentProject', 'memory', null],
    // 9. skills
    ['disabledSkills', 'skills', null],
    // 10. limits
    ['missionMaxRounds', 'limits', 'tasklimits'],
    ['missionMaxMinutes', 'limits', 'tasklimits'],
    ['agentMaxSteps', 'limits', 'tasklimits'],
    ['subagentMaxSteps', 'limits', 'tasklimits'],
    ['agentMaxMinutes', 'limits', 'tasklimits'],
    ['requestTimeoutMin', 'limits', 'tasklimits'],
    ['hardKill', 'limits', 'gpu'],
    ['gpuLock', 'limits', 'gpu'],
    ['minFreeVramMb', 'limits', 'gpu'],
    ['strataSessionSave', 'limits', 'session'],
    ['strataSessionMaxFiles', 'limits', 'session'],
    ['strataSessionMaxGB', 'limits', 'session'],
    ['strataSessionDir', 'limits', 'session'],
    ['strataSessionMinTokens', 'limits', 'session'],
    ['strataSessionIdleSec', 'limits', 'session'],
    ['strataSessionMinGrowTokens', 'limits', 'session'],
    ['strataSessionMaxGBPerDay', 'limits', 'session'],
    // 11. advanced
    ['externalRequestsDir', 'advanced', null],
    ['externalEventsFile', 'advanced', null],
    ['traceTurns', 'advanced', null],
  ];

  const SECTION_OF = {};
  for (const [key, sec, sub] of TABLE) SECTION_OF[key] = [sec, sub];

  const lc = (s) => String(s == null ? '' : s).toLowerCase();

  /**
   * Groups the schema by section and subsection, in SECTIONS order. A key missing from the table goes to advanced.
   * query: text to search (case-insensitive) in the key, spec.title and titleOf(spec); empty query = everything.
   * titleOf(spec) gives the localized title; if it is not passed (or gives nothing) spec.title is used.
   * Sections and subsections without matches are left out.
   */
  function sectionsOf(schema, query, titleOf) {
    const q = lc(String(query == null ? '' : query).trim());
    const titles = (spec) => {
      const own = [spec.key, spec.title];
      if (typeof titleOf === 'function') {
        const loc = titleOf(spec);
        if (loc !== undefined && loc !== null) own.push(loc);
        else own.push(spec.title);
      }
      return own;
    };
    const buckets = {};
    for (const sec of SECTIONS) buckets[sec.id] = {};
    for (const spec of schema || []) {
      if (spec.hidden) continue; // hidden from the window, the key stays in the schema
      const [sec, sub] = SECTION_OF[spec.key] || ['advanced', null];
      if (q && !titles(spec).some((s) => lc(s).includes(q))) continue;
      const subKey = sub === null ? '' : sub;
      const subs = buckets[sec];
      if (!subs[subKey]) subs[subKey] = [];
      subs[subKey].push(spec);
    }
    const out = [];
    for (const sec of SECTIONS) {
      const subsOut = [];
      for (const sub of sec.subs) {
        const items = buckets[sec.id][sub === null ? '' : sub];
        if (items && items.length) subsOut.push({ id: sub, items });
      }
      if (subsOut.length) out.push({ id: sec.id, subs: subsOut });
    }
    return out;
  }

  // Risky settings: risky = {on: [keys], off: [keys]} from main (RISKY_ON / RISKY_OFF). Null-safe everywhere.
  // 'on' is risky when the value is true, 'off' when the value is false.
  const riskyList = (risky, type) => (risky && Array.isArray(risky[type]) ? risky[type] : []);

  /** Type of the risky list the key is in: 'on', 'off' or '' (not risky). Used for the shield icon. */
  function isRisky(key, values, risky) {
    if (riskyList(risky, 'on').includes(key)) return 'on';
    if (riskyList(risky, 'off').includes(key)) return 'off';
    return '';
  }

  /** True when the key is in its risky position right now. */
  function isRiskyNow(key, values, risky) {
    const type = isRisky(key, values, risky);
    const v = values ? values[key] : undefined;
    if (type === 'on') return v === true;
    if (type === 'off') return v === false;
    return false;
  }

  /** Number of risky keys in the risky position. keys = optional list (a section); without it, all risky keys. */
  function riskyCount(values, risky, keys) {
    const list = Array.isArray(keys) ? keys : [...riskyList(risky, 'on'), ...riskyList(risky, 'off')];
    let n = 0;
    for (const key of list) if (isRiskyNow(key, values, risky)) n++;
    return n;
  }

  /** Number of risky settings turned on in one section (sectionId), by the same SECTION_OF rule as sectionsOf. */
  function sectionRisky(sectionId, schema, values, risky) {
    const keys = [];
    for (const spec of schema || []) {
      const [sec] = SECTION_OF[spec.key] || ['advanced', null];
      if (sec === sectionId) keys.push(spec.key);
    }
    return riskyCount(values, risky, keys);
  }

  return { SECTIONS, SECTION_OF, sectionsOf, isRisky, isRiskyNow, riskyCount, sectionRisky };
})();
if (typeof module !== 'undefined') module.exports = SetSections;
else window.SetSections = SetSections;
