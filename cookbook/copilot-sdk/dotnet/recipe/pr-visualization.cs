#:package GitHub.Copilot.SDK@*
#:property PublishAot=false

using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
// The GitHub.Copilot.SDK package exposes the GitHub.Copilot namespace.
using GitHub.Copilot;

// ============================================================================
// Git & GitHub Detection
// ============================================================================

string? gitPath = null;

[DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
static extern int GetLongPathName(string shortPath, StringBuilder longPath, int capacity);

static StringComparison PathComparison =>
    OperatingSystem.IsWindows() || OperatingSystem.IsMacOS()
        ? StringComparison.OrdinalIgnoreCase
        : StringComparison.Ordinal;

string ExpandShortPath(string path)
{
    if (!OperatingSystem.IsWindows()) return path;
    var builder = new StringBuilder(512);
    while (true)
    {
        var length = GetLongPathName(path, builder, builder.Capacity);
        if (length == 0) return path;
        if (length < builder.Capacity) return builder.ToString(0, length);
        builder.Capacity = length + 1;
    }
}

string NormalizePath(string path) => ExpandShortPath(RealPath(path));

bool IsInsideDirectory(string child, string parent)
{
    child = NormalizePath(child);
    parent = NormalizePath(parent);
    if (string.Equals(child, parent, PathComparison)) return true;
    var prefix = parent.EndsWith(Path.DirectorySeparatorChar) ? parent : parent + Path.DirectorySeparatorChar;
    return child.StartsWith(prefix, PathComparison);
}

string RealPath(string path, int depth = 0)
{
    var full = Path.GetFullPath(path);
    var current = Path.GetPathRoot(full) ?? "";
    foreach (var part in full[current.Length..].Split(new[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar }, StringSplitOptions.RemoveEmptyEntries))
    {
        current = Path.Combine(current, part);
        FileSystemInfo info = Directory.Exists(current) ? new DirectoryInfo(current) : new FileInfo(current);
        if (info.LinkTarget is { } target)
        {
            if (depth >= 40) throw new IOException($"Too many levels of symbolic links: {path}");
            current = RealPath(Path.Combine(Path.GetDirectoryName(current)!, target), depth + 1);
        }
    }
    return current;
}

// A bare "git" runs a git file from the current directory before PATH, and the
// current directory is the repository being inspected. Only accept git from
// fully qualified PATH entries, outside that repository, and run it by path.
string? FindGit()
{
    if (gitPath != null) return gitPath;
    var windows = OperatingSystem.IsWindows();
    var repoDir = NormalizePath(Environment.CurrentDirectory);
    foreach (var rawEntry in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator))
    {
        var entry = windows ? rawEntry.Trim().Trim('"') : rawEntry;
        if (entry.Length == 0 || !Path.IsPathFullyQualified(entry)) continue;
        try
        {
            var entryDir = NormalizePath(entry);
            var candidate = Path.Combine(entryDir, windows ? "git.exe" : "git");
            if (!File.Exists(candidate)) continue;
            if (!windows && (File.GetUnixFileMode(candidate) & (UnixFileMode.UserExecute | UnixFileMode.GroupExecute | UnixFileMode.OtherExecute)) == 0) continue;
            var resolved = NormalizePath(candidate);
            if (IsInsideDirectory(resolved, repoDir)) continue;
            gitPath = resolved;
            return gitPath;
        }
        catch (Exception)
        {
            // Skip PATH entries that cannot be read
        }
    }
    return null;
}

ProcessStartInfo GitStartInfo(string git, params string[] args)
{
    var info = new ProcessStartInfo { FileName = git, UseShellExecute = false, CreateNoWindow = true };
    foreach (var arg in args) info.ArgumentList.Add(arg);
    return info;
}

bool IsGitRepo()
{
    try
    {
        var git = FindGit();
        if (git == null) return false;
        var startInfo = GitStartInfo(git, "rev-parse", "--git-dir");
        startInfo.RedirectStandardOutput = true;
        startInfo.RedirectStandardError = true;
        var proc = Process.Start(startInfo);
        proc?.WaitForExit();
        return proc?.ExitCode == 0;
    }
    catch
    {
        return false;
    }
}

string? GetGitHubRemote()
{
    try
    {
        var git = FindGit();
        if (git == null) return null;
        var startInfo = GitStartInfo(git, "remote", "get-url", "origin");
        startInfo.RedirectStandardOutput = true;
        var proc = Process.Start(startInfo);

        var remoteUrl = proc?.StandardOutput.ReadToEnd().Trim();
        proc?.WaitForExit();

        if (string.IsNullOrEmpty(remoteUrl)) return null;

        // Handle SSH: git@github.com:owner/repo.git
        var sshMatch = System.Text.RegularExpressions.Regex.Match(
            remoteUrl, @"git@github\.com:(.+/.+?)(?:\.git)?$");
        if (sshMatch.Success) return sshMatch.Groups[1].Value;

        // Handle HTTPS: https://github.com/owner/repo.git
        var httpsMatch = System.Text.RegularExpressions.Regex.Match(
            remoteUrl, @"https://github\.com/(.+/.+?)(?:\.git)?$");
        if (httpsMatch.Success) return httpsMatch.Groups[1].Value;

        return null;
    }
    catch
    {
        return null;
    }
}

string? ParseRepoArg(string[] args)
{
    var repoIndex = Array.IndexOf(args, "--repo");
    if (repoIndex != -1 && repoIndex + 1 < args.Length)
    {
        return args[repoIndex + 1];
    }
    return null;
}

string PromptForRepo()
{
    Console.Write("Enter GitHub repo (owner/repo): ");
    return Console.ReadLine()?.Trim() ?? "";
}

// ============================================================================
// Main Application
// ============================================================================

Console.WriteLine("🔍 PR Age Chart Generator\n");

// Determine the repository
var repo = ParseRepoArg(args);

if (!string.IsNullOrEmpty(repo))
{
    Console.WriteLine($"📦 Using specified repo: {repo}");
}
else if (IsGitRepo())
{
    var detected = GetGitHubRemote();
    if (detected != null)
    {
        repo = detected;
        Console.WriteLine($"📦 Detected GitHub repo: {repo}");
    }
    else
    {
        Console.WriteLine("⚠️  Git repo found but no GitHub remote detected.");
        repo = PromptForRepo();
    }
}
else
{
    Console.WriteLine("📁 Not in a git repository.");
    repo = PromptForRepo();
}

if (string.IsNullOrEmpty(repo) || !repo.Contains('/'))
{
    Console.WriteLine("❌ Invalid repo format. Expected: owner/repo");
    return;
}

var parts = repo.Split('/');
var owner = parts[0];
var repoName = parts[1];

// Create Copilot client - no custom tools needed!
await using var client = new CopilotClient(new CopilotClientOptions { LogLevel = CopilotLogLevel.Error });
await client.StartAsync();

var session = await client.CreateSessionAsync(new SessionConfig
{
    Model = "auto",
    OnPermissionRequest = PermissionHandler.ApproveAll,
    SystemMessage = new SystemMessageConfig
    {
        Content = $"""
<context>
You are analyzing pull requests for the GitHub repository: {owner}/{repoName}
The current working directory is: {Environment.CurrentDirectory}
</context>

<instructions>
- Use the GitHub MCP Server tools to fetch PR data
- Use your file and code execution tools to generate charts
- Save any generated images to the current working directory
- Be concise in your responses
</instructions>
"""
    }
});

// Set up event handling
session.On<SessionEvent>(evt =>
{
    switch (evt)
    {
        case AssistantMessageEvent msg:
            Console.WriteLine($"\n🤖 {msg.Data.Content}\n");
            break;
        case ToolExecutionStartEvent toolStart:
            Console.WriteLine($"  ⚙️  {toolStart.Data.ToolName}");
            break;
    }
});

// Initial prompt - let Copilot figure out the details
Console.WriteLine("\n📊 Starting analysis...\n");

await session.SendAsync(new MessageOptions
{
    Prompt = $"""
      Fetch the open pull requests for {owner}/{repoName} from the last week.
      Calculate the age of each PR in days.
      Then generate a bar chart image showing the distribution of PR ages
      (group them into sensible buckets like <1 day, 1-3 days, etc.).
      Save the chart as "pr-age-chart.png" in the current directory.
      Finally, summarize the PR health - average age, oldest PR, and how many might be considered stale.
    """
});

// Interactive loop
Console.WriteLine("\n💡 Ask follow-up questions or type \"exit\" to quit.\n");
Console.WriteLine("Examples:");
Console.WriteLine("  - \"Expand to the last month\"");
Console.WriteLine("  - \"Show me the 5 oldest PRs\"");
Console.WriteLine("  - \"Generate a pie chart instead\"");
Console.WriteLine("  - \"Group by author instead of age\"");
Console.WriteLine();

while (true)
{
    Console.Write("You: ");
    var input = Console.ReadLine()?.Trim();

    if (string.IsNullOrEmpty(input)) continue;
    if (input.ToLower() is "exit" or "quit")
    {
        Console.WriteLine("👋 Goodbye!");
        break;
    }

    await session.SendAsync(new MessageOptions { Prompt = input });
}
