// Switches that make the app riskier need a yes in a native dialog, which the page cannot fake.
const RISKY_ON = [
  'allowWorkspaceEdit', 'allowWorkspaceCommand', 'allowDataRun', 'allowTestRun', 'allowShell', 'allowFileWrite', 'allowFileRead', 'webSearchEnabled', 'allowComputerActions', 'cloudEnabled',
  'browserEnabled', 'voiceEnabled', 'agentNodeTool'];
const RISKY_OFF = ['confirmWorkspaceEdits', 'localOnly', 'blockPageNetwork', 'secretScan', 'redactLogs'];

/** The keys whose new value makes the app riskier than the current one. */
function turning(values, currentValues) {
  return [
    ...RISKY_ON.filter((k) => values[k] === true && currentValues[k] !== true),
    ...RISKY_OFF.filter((k) => values[k] === false && currentValues[k] !== false),
  ];
}

module.exports = { RISKY_ON, RISKY_OFF, turning };
