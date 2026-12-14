// Launch isolated Java, Fabric, CLI and agent processes with OS tooling only.
// Each fixture supplies its own credentials, policies, ports and data paths.
const tooling = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "HOME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",
  "JAVA_HOME",
  "PYTHONUTF8",
  "MC_TEST_JAR",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
  "NODE_USE_SYSTEM_CA",
]);

export function fixtureEnv(source = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(source).filter(([key]) => tooling.has(key.toUpperCase())),
  );
}
