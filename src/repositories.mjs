const windowsWalker = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$ignored = @('.git', '.hg', '.svn', 'node_modules', '.venv', '.cache')
$queue = [System.Collections.Generic.Queue[object]]::new()
$queue.Enqueue(@((Get-Location).Path, 0))
$visited = 0
while ($queue.Count -and $visited -lt 700) {
  $item = $queue.Dequeue()
  $visited++
  $marker = [System.IO.Path]::Combine([string]$item[0], '.git')
  if ([System.IO.File]::Exists($marker) -or [System.IO.Directory]::Exists($marker)) {
    [Console]::Write($marker + [char]0)
  }
  if ($item[1] -ge 4) { continue }
  foreach ($folder in Get-ChildItem -LiteralPath $item[0] -Directory -Force) {
    if ($folder.Name -in $ignored -or $folder.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { continue }
    if ($queue.Count -lt 700) { $queue.Enqueue(@($folder.FullName, $item[1] + 1)) }
  }
}
`;

export async function findGitMarkers(run, root) {
  if (!root) return [];
  const windows = /^(?:[a-z]:[/\\]|\\\\)/i.test(root);
  const command = windows ? "powershell.exe" : "find";
  const args = windows ? ["-NoProfile", "-NonInteractive", "-Command",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n" + windowsWalker]
    : [".", "-maxdepth", "5", "-name", ".git", "-print0", "-prune", "-o", "(",
      "-name", "node_modules", "-o", "-name", ".venv", "-o", "-name", ".cache", "-o", "-name", ".hg", ")", "-prune"];
  const { stdout } = await run(command, args, { cwd: root, timeout: 4_000 });
  return stdout.split("\0").filter(Boolean).slice(0, 100);
}
