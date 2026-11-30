// The native fixture requires every named test to have actually passed; a
// successful Node process with skipped or missing tests is not qualification.
export function assertCompleteTap(output,expected){
 if(typeof output!=='string'||!Array.isArray(expected)||expected.length===0||new Set(expected).size!==expected.length)throw Error('SYNTHETIC_BURI_TEST_COVERAGE_UNCONFIRMED');
 const passed=[...output.matchAll(/^ok [0-9]+ - (.+)$/gm)].map(match=>match[1]);
 const summaries=[...output.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) ([0-9]+)$/gm)];
 const counts=Object.fromEntries(summaries.map(match=>[match[1],Number(match[2])]));
 if(summaries.length!==6||counts.tests!==expected.length||counts.pass!==expected.length||
  counts.fail!==0||counts.cancelled!==0||counts.skipped!==0||counts.todo!==0||passed.length!==expected.length||
  new Set(passed).size!==passed.length||expected.some(name=>!passed.includes(name)))
  throw Error('SYNTHETIC_BURI_TEST_COVERAGE_UNCONFIRMED');
 return counts.pass;
}

// Fixed reason tokens only. Never echo the PostgreSQL startup log or its paths.
export function postgresStartupReason(tail){
 if(typeof tail!=='string')return 'SYNTHETIC_POSTGRES_START_UNCLASSIFIED';
 const lines=tail.split(/\r?\n/);
 if(lines.some(line=>/LOG:\s+could not create Unix socket .*: Operation not permitted\s*$/.test(line)))
  return 'SYNTHETIC_POSTGRES_UNIX_SOCKET_BLOCKED';
 if(lines.some(line=>/LOG:\s+could not bind Unix address .*: Address already in use\s*$/.test(line)))
  return 'SYNTHETIC_POSTGRES_UNIX_SOCKET_IN_USE';
 return 'SYNTHETIC_POSTGRES_START_UNCLASSIFIED';
}
