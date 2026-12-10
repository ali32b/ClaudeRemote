// ClaudeRemote tray app: sits next to the clock, runs the bridge hidden and
// keeps it alive. No console window, no scheduled-task dependency.
//
// Built with the .NET Framework compiler (C# 5):
//   csc /target:winexe /win32icon:icon.ico /out:ClaudeRemoteTray.exe ...
//
// Behaviour:
//   - starts node bridge/bin/claude-remote-bridge.mjs with bridge\run.args
//     from the repo folder, hidden, output appended to bridge.log
//   - holds the ClaudeRemoteBridge mutex while its bridge runs, so a manual
//     start-bridge.cmd refuses instead of starting a second copy
//   - green icon = bridge answering on :8787, amber = starting/restarting,
//     red = offline, grey = stopped by hand
//   - restarts the bridge after a crash (10s doubling to 120s)
//   - menu: copy pairing link, open log, open folder, restart, stop/start,
//     exit (stops the bridge)

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace ClaudeRemoteTray
{
    internal static class Program
    {
        [STAThread]
        private static void Main(string[] args)
        {
            bool wantWindow = args != null && Array.IndexOf(args, "--pair") >= 0;
            if (wantWindow)
            {
                // A tray is already running: ask it to show its dashboard
                // instead of starting a second copy.
                try
                {
                    EventWaitHandle door = EventWaitHandle.OpenExisting("ClaudeRemoteShowWindow");
                    door.Set();
                    door.Close();
                    return;
                }
                catch { }
            }
            bool createdNew;
            using (Mutex single = new Mutex(true, "ClaudeRemoteTray", out createdNew))
            {
                if (!createdNew) return;
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new TrayContext(wantWindow));
            }
        }
    }

    internal enum BridgeState
    {
        Starting,
        Online,
        Restarting,
        Down,
        Stopped
    }

    internal sealed class TrayContext : ApplicationContext, IBridgeHost
    {
        private const int BridgePort = 8787;

        private readonly string baseDir;
        private readonly string repoDir;
        private readonly string bridgeLog;
        private readonly string trayLog;
        private readonly object ioLock = new object();

        private readonly NotifyIcon tray;
        private readonly ContextMenuStrip menu;
        private readonly ToolStripMenuItem headerItem;
        private readonly ToolStripMenuItem openItem;
        private readonly ToolStripMenuItem pairItem;
        private readonly ToolStripMenuItem copyLinkItem;
        private readonly ToolStripMenuItem logItem;
        private readonly ToolStripMenuItem folderItem;
        private readonly ToolStripMenuItem restartItem;
        private readonly ToolStripMenuItem stopItem;
        private readonly ToolStripMenuItem startItem;
        private readonly ToolStripMenuItem exitItem;
        private readonly System.Windows.Forms.Timer timer;
        private readonly EventWaitHandle showEvent;

        private Process child;
        private Mutex bridgeGuard;
        private bool guardHeld;
        private bool autoRestart = true;
        private int backoff = 10;
        private DateTime nextAttempt = DateTime.MinValue;
        private DateTime childStarted = DateTime.MinValue;
        private BridgeState state = BridgeState.Starting;
        private bool wasOnline;
        private bool firstState = true;
        private bool manualRestart;
        private string pairLink;
        private MainWindow mainWindow;

        // Probe debounce: one missed 400 ms probe is not a dead bridge.
        private int failedProbes;
        private bool everServed;
        private bool downNotified;
        private DateTime portDownSince = DateTime.MinValue;

        // Tunnel URL scanned from the log, refreshed at most every 10 s.
        private string tunnelCache;
        private DateTime tunnelCacheAt = DateTime.MinValue;

        private static readonly Dictionary<Color, Icon> iconCache = new Dictionary<Color, Icon>();

        public TrayContext(bool showWindow)
        {
            baseDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "ClaudeRemote");
            Directory.CreateDirectory(baseDir);
            repoDir = LoadRepoDir();
            bridgeLog = Path.Combine(baseDir, "bridge.log");
            trayLog = Path.Combine(baseDir, "tray.log");
            RotateLog(bridgeLog, 2 * 1024 * 1024);
            RotateLog(trayLog, 256 * 1024);

            menu = new ContextMenuStrip();
            menu.ShowImageMargin = false;
            menu.Font = new Font("Segoe UI", 9.5f, FontStyle.Regular, GraphicsUnit.Point);
            menu.Padding = new Padding(2, 6, 2, 6);
            menu.Renderer = new DarkRenderer();

            headerItem = NewItem("ClaudeRemote bridge", null);
            headerItem.Enabled = false;
            headerItem.Tag = "header";
            openItem = NewItem("Open ClaudeRemote...", delegate { OpenMainWindow(); });
            pairItem = NewItem("Pair a phone...", delegate { OpenMainWindow(); });
            copyLinkItem = NewItem("Copy pairing link", CopyPairLink);
            logItem = NewItem("Open bridge log", OpenLog);
            folderItem = NewItem("Open logs folder", OpenFolder);
            restartItem = NewItem("Restart bridge", RestartBridge);
            stopItem = NewItem("Stop bridge", StopBridge);
            startItem = NewItem("Start bridge", StartBridge);
            exitItem = NewItem("Exit (stops bridge)", ExitApp);

            menu.Items.Add(headerItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(openItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(pairItem);
            menu.Items.Add(copyLinkItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(logItem);
            menu.Items.Add(folderItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(restartItem);
            menu.Items.Add(stopItem);
            menu.Items.Add(startItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(exitItem);
            menu.Opening += MenuOpening;

            tray = new NotifyIcon();
            tray.ContextMenuStrip = menu;
            tray.Icon = IconFor(Color.FromArgb(245, 158, 11));
            tray.Text = "ClaudeRemote bridge";
            tray.Visible = true;
            // A left click opens the dashboard; the context menu stays on the
            // right button.
            tray.MouseUp += delegate(object s, MouseEventArgs e)
            {
                if (e.Button == MouseButtons.Left) OpenMainWindow();
            };
            tray.DoubleClick += delegate { OpenMainWindow(); };

            showEvent = new EventWaitHandle(false, EventResetMode.AutoReset,
                "ClaudeRemoteShowWindow");

            LogTray("tray started (pid " + Process.GetCurrentProcess().Id + ")");
            TryStart();

            timer = new System.Windows.Forms.Timer();
            timer.Interval = 3000;
            timer.Tick += delegate
            {
                RefreshStatus();
                if (showEvent.WaitOne(0)) OpenMainWindow();
            };
            timer.Start();

            if (showWindow) OpenMainWindow();
        }

        // ---------- menu plumbing ----------

        private ToolStripMenuItem NewItem(string text, EventHandler onClick)
        {
            ToolStripMenuItem item = new ToolStripMenuItem(text);
            item.Padding = new Padding(0, 4, 0, 4);
            item.ForeColor = Color.FromArgb(226, 232, 240);
            if (onClick != null) item.Click += onClick;
            return item;
        }

        private void MenuOpening(object sender, System.ComponentModel.CancelEventArgs e)
        {
            RefreshPairLink();
            stopItem.Enabled = state != BridgeState.Stopped;
            startItem.Enabled = state == BridgeState.Stopped;
        }

        private void RefreshPairLink()
        {
            string found = null;
            string fallback = null;
            try
            {
                if (File.Exists(bridgeLog))
                {
                    Queue<string> tail = new Queue<string>();
                    foreach (string line in File.ReadLines(bridgeLog))
                    {
                        tail.Enqueue(line);
                        if (tail.Count > 600) tail.Dequeue();
                    }
                    Regex re = new Regex(@"(https?://[^\s""]+/pair\?c=[A-Za-z0-9]+)");
                    foreach (string line in tail)
                    {
                        Match m = re.Match(line);
                        if (!m.Success) continue;
                        string url = m.Groups[1].Value;
                        fallback = url;
                        if (url.StartsWith("https://")) found = url;
                    }
                }
            }
            catch { }
            if (found == null) found = fallback;
            pairLink = found;
        }

        private void OpenMainWindow()
        {
            if (mainWindow != null && !mainWindow.IsDisposed)
            {
                if (mainWindow.WindowState == FormWindowState.Minimized)
                    mainWindow.WindowState = FormWindowState.Normal;
                mainWindow.Activate();
                return;
            }
            mainWindow = new MainWindow(this);
            mainWindow.Show();
            mainWindow.Activate();
        }

        private void CopyPairLink(object sender, EventArgs e)
        {
            string link = FetchPairLink();
            if (link == null)
            {
                RefreshPairLink();
                link = pairLink;
            }
            if (link == null)
            {
                tray.ShowBalloonTip(3000, "ClaudeRemote",
                    "The bridge is not running.", ToolTipIcon.None);
                return;
            }
            try
            {
                Clipboard.SetText(link);
                tray.ShowBalloonTip(3000, "ClaudeRemote",
                    "Pairing link copied. It expires 30 minutes after the bridge starts.",
                    ToolTipIcon.None);
            }
            catch { }
        }

        private static string FetchPairLink()
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(
                    "http://127.0.0.1:8787/pair/link");
                req.Proxy = null;
                req.Timeout = 1500;
                req.ReadWriteTimeout = 1500;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                using (StreamReader reader = new StreamReader(resp.GetResponseStream()))
                {
                    string json = reader.ReadToEnd();
                    Match m = Regex.Match(json, "\"link\"\\s*:\\s*\"([^\"]+)\"");
                    if (m.Success) return m.Groups[1].Value;
                }
            }
            catch { }
            return null;
        }

        private void OpenLog(object sender, EventArgs e)
        {
            OpenWithNotepad(bridgeLog);
        }

        private void OpenFolder(object sender, EventArgs e)
        {
            try { Process.Start("explorer.exe", "\"" + baseDir + "\""); }
            catch { }
        }

        private void RestartBridge(object sender, EventArgs e)
        {
            LogTray("restart requested");
            if (child != null && !SafeHasExited(child))
            {
                manualRestart = true;
                try { child.Kill(); } catch { }
            }
            else if (PortOpen())
            {
                tray.ShowBalloonTip(3000, "ClaudeRemote",
                    "The bridge was started outside the tray. Stop it there first.",
                    ToolTipIcon.Info);
            }
            else
            {
                autoRestart = true;
                nextAttempt = DateTime.MinValue;
                TryStart();
            }
        }

        private void StopBridge(object sender, EventArgs e)
        {
            autoRestart = false;
            nextAttempt = DateTime.MinValue;
            LogTray("stopped by user");
            if (child != null && !SafeHasExited(child))
            {
                try { child.Kill(); } catch { }
            }
            ReleaseGuard();
            SetState(BridgeState.Stopped);
        }

        private void StartBridge(object sender, EventArgs e)
        {
            autoRestart = true;
            backoff = 10;
            nextAttempt = DateTime.MinValue;
            LogTray("start requested");
            TryStart();
        }

        private void ExitApp(object sender, EventArgs e)
        {
            LogTray("exit requested");
            autoRestart = false;
            if (child != null && !SafeHasExited(child))
            {
                try { child.Kill(); } catch { }
            }
            ReleaseGuard();
            timer.Stop();
            try { showEvent.Close(); } catch { }
            tray.Visible = false;
            ExitThread();
        }

        // ---------- bridge lifecycle ----------

        private void TryStart()
        {
            if (PortOpen())
            {
                SetState(BridgeState.Online);
                return;
            }
            if (child != null && !SafeHasExited(child)) return;

            if (!AcquireGuard())
            {
                // Some other process is starting or running the bridge.
                nextAttempt = DateTime.Now.AddSeconds(5);
                SetState(BridgeState.Starting);
                return;
            }

            string node = FindNode();
            if (node == null)
            {
                LogTray("node.exe was not found on PATH");
                SetState(BridgeState.Down);
                ReleaseGuard();
                return;
            }
            if (!Directory.Exists(repoDir))
            {
                LogTray("repo folder is missing: " + repoDir);
                SetState(BridgeState.Down);
                ReleaseGuard();
                return;
            }

            string runArgs = ReadRunArgs();
            ProcessStartInfo psi = new ProcessStartInfo(
                node, "bridge/bin/claude-remote-bridge.mjs " + runArgs);
            psi.WorkingDirectory = repoDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;

            Process p = new Process();
            p.StartInfo = psi;
            p.OutputDataReceived += delegate(object s, DataReceivedEventArgs ev)
            {
                if (ev.Data != null) AppendBridgeLog(ev.Data);
            };
            p.ErrorDataReceived += delegate(object s, DataReceivedEventArgs ev)
            {
                if (ev.Data != null) AppendBridgeLog(ev.Data);
            };
            try
            {
                p.Start();
                p.BeginOutputReadLine();
                p.BeginErrorReadLine();
            }
            catch (Exception ex)
            {
                LogTray("start failed: " + ex.Message);
                SetState(BridgeState.Down);
                try { p.Dispose(); } catch { }
                return;
            }
            child = p;
            childStarted = DateTime.Now;
            everServed = false;
            failedProbes = 0;
            downNotified = false;
            portDownSince = DateTime.MinValue;
            LogTray("starting bridge (pid " + p.Id + "): node " + runArgs);
            AppendBridgeLog("[tray] starting bridge");
            SetState(BridgeState.Starting);
        }

        private void RefreshStatus()
        {
            if (child != null && SafeHasExited(child))
            {
                int code = -1;
                try { code = child.ExitCode; } catch { }
                LogTray("bridge exited with code " + code);
                try { child.Dispose(); } catch { }
                child = null;
                everServed = false;
                failedProbes = 0;
                portDownSince = DateTime.MinValue;
                if (autoRestart)
                {
                    if (manualRestart)
                    {
                        manualRestart = false;
                        backoff = 10;
                        nextAttempt = DateTime.MinValue;
                        LogTray("restarting now (requested from the menu)");
                    }
                    else
                    {
                        if ((DateTime.Now - childStarted).TotalSeconds > 300) backoff = 10;
                        nextAttempt = DateTime.Now.AddSeconds(backoff);
                        LogTray("restart in " + backoff + " seconds");
                        backoff = Math.Min(backoff * 2, 120);
                    }
                }
            }

            bool port = PortOpen();
            if (port)
            {
                failedProbes = 0;
                portDownSince = DateTime.MinValue;
                downNotified = false;
                everServed = true;
                if (!wasOnline)
                {
                    wasOnline = true;
                    LogTray("bridge is answering on :" + BridgePort);
                    if (!firstState && autoRestart)
                        tray.ShowBalloonTip(3000, "ClaudeRemote", "Bridge is online.",
                            ToolTipIcon.None);
                }
                nextAttempt = DateTime.MinValue;
                SetState(BridgeState.Online);
                return;
            }

            // One missed 400 ms probe is not a dead bridge: the process may be
            // busy in GC or writing a transcript while the listener is still
            // healthy. Three misses in a row (9 s) are what count as down.
            failedProbes++;
            if (failedProbes < 3) return;
            if (portDownSince == DateTime.MinValue) portDownSince = DateTime.Now;

            if (wasOnline)
            {
                wasOnline = false;
                LogTray("bridge stopped answering (3 missed probes)");
                if (autoRestart && !downNotified)
                {
                    downNotified = true;
                    tray.ShowBalloonTip(3000, "ClaudeRemote",
                        "Bridge went down. Restarting it.", ToolTipIcon.None);
                }
            }

            if (!autoRestart)
            {
                SetState(BridgeState.Stopped);
                return;
            }

            if (child != null)
            {
                double age = (DateTime.Now - childStarted).TotalSeconds;
                if (!everServed)
                {
                    // Never served a single request: stuck in startup. Kill it
                    // after the 90 s grace so the backoff can try again.
                    if (age >= 90)
                    {
                        LogTray("bridge never opened the port in 90 s; killing it");
                        try { child.Kill(); } catch { }
                    }
                    else SetState(BridgeState.Starting);
                    return;
                }
                // It has served before. A tunnel restart or a long GC can hold
                // the listener briefly; give it two minutes before killing.
                if ((DateTime.Now - portDownSince).TotalSeconds >= 120)
                {
                    LogTray("bridge has not answered for two minutes; killing it");
                    try { child.Kill(); } catch { }
                    portDownSince = DateTime.MinValue;
                    return;
                }
                SetState(BridgeState.Restarting);
                return;
            }

            if (DateTime.Now >= nextAttempt) TryStart();
            else SetState(BridgeState.Restarting);
        }

        private bool AcquireGuard()
        {
            if (guardHeld) return true;
            Mutex m = null;
            try
            {
                bool createdNew;
                m = new Mutex(false, "ClaudeRemoteBridge", out createdNew);
                bool ok = false;
                try { ok = m.WaitOne(0); }
                catch (AbandonedMutexException) { ok = true; }
                if (ok)
                {
                    bridgeGuard = m;
                    guardHeld = true;
                    return true;
                }
                m.Dispose();
                return false;
            }
            catch
            {
                if (m != null) { try { m.Dispose(); } catch { } }
                return false;
            }
        }

        private void ReleaseGuard()
        {
            if (!guardHeld || bridgeGuard == null) return;
            try { bridgeGuard.ReleaseMutex(); } catch { }
            try { bridgeGuard.Dispose(); } catch { }
            bridgeGuard = null;
            guardHeld = false;
        }

        // ---------- dashboard surface ----------

        public BridgeState State { get { return state; } }

        public string MachineName { get { return Environment.MachineName; } }

        public string LanUrl
        {
            get
            {
                // Prefer a real Ethernet/Wi-Fi adapter. DNS order here also
                // lists the WARP tunnel's 10.0.0.1, which phones cannot reach.
                try
                {
                    foreach (NetworkInterface ni in NetworkInterface.GetAllNetworkInterfaces())
                    {
                        if (ni.OperationalStatus != OperationalStatus.Up) continue;
                        if (ni.NetworkInterfaceType != NetworkInterfaceType.Ethernet
                            && ni.NetworkInterfaceType != NetworkInterfaceType.Wireless80211)
                            continue;
                        string desc = (ni.Name + " " + ni.Description).ToLowerInvariant();
                        if (desc.IndexOf("warp") >= 0 || desc.IndexOf("virtual") >= 0
                            || desc.IndexOf("loopback") >= 0) continue;
                        foreach (UnicastIPAddressInformation ua in ni.GetIPProperties().UnicastAddresses)
                        {
                            if (ua.Address.AddressFamily == AddressFamily.InterNetwork
                                && !IPAddress.IsLoopback(ua.Address))
                                return "http://" + ua.Address + ":" + BridgePort;
                        }
                    }
                }
                catch { }
                try
                {
                    foreach (IPAddress a in Dns.GetHostAddresses(Dns.GetHostName()))
                    {
                        if (a.AddressFamily == AddressFamily.InterNetwork
                            && !IPAddress.IsLoopback(a))
                            return "http://" + a + ":" + BridgePort;
                    }
                }
                catch { }
                return "http://127.0.0.1:" + BridgePort;
            }
        }

        public string TunnelUrl
        {
            get
            {
                if ((DateTime.Now - tunnelCacheAt).TotalSeconds < 10) return tunnelCache;
                tunnelCacheAt = DateTime.Now;
                tunnelCache = null;
                try
                {
                    if (File.Exists(bridgeLog))
                    {
                        Queue<string> tail = new Queue<string>();
                        foreach (string line in File.ReadLines(bridgeLog))
                        {
                            tail.Enqueue(line);
                            if (tail.Count > 400) tail.Dequeue();
                        }
                        Regex re = new Regex(@"remote URL:\s*(https://\S+)");
                        foreach (string line in tail)
                        {
                            Match m = re.Match(line);
                            if (m.Success) tunnelCache = m.Groups[1].Value;
                        }
                    }
                }
                catch { }
                return tunnelCache;
            }
        }

        public string ProcessLine
        {
            get
            {
                if (child == null || SafeHasExited(child)) return "not running under the tray";
                TimeSpan up = DateTime.Now - childStarted;
                string uptime = up.TotalHours >= 1
                    ? string.Format("{0}h {1:00}m", (int)up.TotalHours, up.Minutes)
                    : string.Format("{0}m {1:00}s", up.Minutes, up.Seconds);
                return "pid " + child.Id + "   |   up " + uptime;
            }
        }

        public bool StartWithWindows
        {
            get { return File.Exists(StartupVbsPath()) || TaskEnabled(); }
            set
            {
                try
                {
                    if (value) WriteAutostartVbs();
                    else if (File.Exists(StartupVbsPath())) File.Delete(StartupVbsPath());
                    RunQuiet("schtasks.exe", value
                        ? "/Change /TN \"ClaudeRemoteBridge\" /ENABLE"
                        : "/Change /TN \"ClaudeRemoteBridge\" /DISABLE");
                    LogTray("start with Windows " + (value ? "on" : "off"));
                }
                catch { }
            }
        }

        public bool RemotePairing
        {
            get { return ReadRunArgs().IndexOf("--pair-remote") >= 0; }
            set
            {
                try
                {
                    string f = Path.Combine(repoDir, "bridge", "run.args");
                    string args = File.Exists(f) ? File.ReadAllText(f).Trim() : "";
                    List<string> parts = new List<string>(args.Split(
                        new char[] { ' ', '\t', '\r', '\n' },
                        StringSplitOptions.RemoveEmptyEntries));
                    parts.RemoveAll(delegate(string s) { return s == "--pair-remote"; });
                    if (value) parts.Add("--pair-remote");
                    File.WriteAllText(f, string.Join(" ", parts.ToArray()) + "\r\n");
                    LogTray("remote pairing " + (value ? "on" : "off") + " (run.args)");
                }
                catch { }
            }
        }

        public string StateDir { get { return PushStateDir(); } }

        public string PushKeyPath
        {
            get
            {
                string custom = ArgValue("--fcm");
                return custom != null
                    ? custom
                    : Path.Combine(PushStateDir(), "fcm-service-account.json");
            }
        }

        public bool PushReady { get { return File.Exists(PushKeyPath); } }

        public bool PushConfigured
        {
            get { return File.Exists(Path.Combine(PushStateDir(), "google-services.json")); }
        }

        public int PushDevices
        {
            get
            {
                try
                {
                    string f = Path.Combine(PushStateDir(), "push-devices.json");
                    if (!File.Exists(f)) return 0;
                    return Regex.Matches(File.ReadAllText(f), "\"token\"\\s*:").Count;
                }
                catch { return 0; }
            }
        }

        public string PushProject
        {
            get
            {
                try
                {
                    string f = Path.Combine(PushStateDir(), "google-services.json");
                    if (!File.Exists(f)) return null;
                    Match m = Regex.Match(File.ReadAllText(f),
                        "\"project_id\"\\s*:\\s*\"([^\"]+)\"");
                    return m.Success ? m.Groups[1].Value : null;
                }
                catch { return null; }
            }
        }

        public bool PushSending
        {
            get { return ReadRunArgs().IndexOf("--no-push") < 0; }
            set
            {
                try
                {
                    string f = Path.Combine(repoDir, "bridge", "run.args");
                    string args = File.Exists(f) ? File.ReadAllText(f).Trim() : "";
                    List<string> parts = new List<string>(args.Split(
                        new char[] { ' ', '\t', '\r', '\n' },
                        StringSplitOptions.RemoveEmptyEntries));
                    parts.RemoveAll(delegate(string s) { return s == "--no-push"; });
                    if (!value) parts.Add("--no-push");
                    File.WriteAllText(f, string.Join(" ", parts.ToArray()) + "\r\n");
                    LogTray("push sending " + (value ? "on" : "off") + " (run.args)");
                }
                catch { }
            }
        }

        private string PushStateDir()
        {
            string custom = ArgValue("--state-dir");
            if (custom != null) return custom;
            return Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                ".claude-remote");
        }

        private string ArgValue(string name)
        {
            string[] parts = ReadRunArgs().Split(
                new char[] { ' ', '\t', '\r', '\n' },
                StringSplitOptions.RemoveEmptyEntries);
            for (int i = 0; i < parts.Length - 1; i++)
            {
                if (parts[i] == name) return parts[i + 1];
            }
            return null;
        }

        public string RepoDir { get { return repoDir; } }
        public string BridgeLog { get { return bridgeLog; } }
        public string BaseDir { get { return baseDir; } }

        public void RequestRestart() { RestartBridge(null, EventArgs.Empty); }
        public void RequestStop() { StopBridge(null, EventArgs.Empty); }
        public void RequestStart() { StartBridge(null, EventArgs.Empty); }

        private static string StartupVbsPath()
        {
            return Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.Startup),
                "ClaudeRemoteBridge.vbs");
        }

        private void WriteAutostartVbs()
        {
            string exe = Application.ExecutablePath;
            string content = "Set sh = CreateObject(\"WScript.Shell\")\r\n"
                + "sh.Run \"\"\"" + exe + "\"\"\", 0, False\r\n";
            File.WriteAllText(StartupVbsPath(), content);
        }

        private static bool TaskEnabled()
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo("schtasks.exe",
                    "/Query /TN \"ClaudeRemoteBridge\" /FO LIST");
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                using (Process p = Process.Start(psi))
                {
                    string text = p.StandardOutput.ReadToEnd();
                    p.WaitForExit(3000);
                    if (text.IndexOf("Disabled", StringComparison.OrdinalIgnoreCase) >= 0)
                        return false;
                    return text.IndexOf("Ready", StringComparison.OrdinalIgnoreCase) >= 0
                        || text.IndexOf("Running", StringComparison.OrdinalIgnoreCase) >= 0;
                }
            }
            catch { return false; }
        }

        private static void RunQuiet(string exe, string args)
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(exe, args);
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                using (Process p = Process.Start(psi))
                {
                    p.StandardOutput.ReadToEnd();
                    p.StandardError.ReadToEnd();
                    p.WaitForExit(3000);
                }
            }
            catch { }
        }

        // ---------- status surface ----------

        private void SetState(BridgeState s)
        {
            state = s;
            Color color;
            string label;
            switch (s)
            {
                case BridgeState.Online:
                    color = Color.FromArgb(52, 211, 153);
                    label = "online";
                    break;
                case BridgeState.Starting:
                    color = Color.FromArgb(245, 158, 11);
                    label = "starting";
                    break;
                case BridgeState.Restarting:
                    color = Color.FromArgb(245, 158, 11);
                    label = "restarting";
                    break;
                case BridgeState.Stopped:
                    color = Color.FromArgb(148, 163, 184);
                    label = "stopped";
                    break;
                default:
                    color = Color.FromArgb(244, 63, 94);
                    label = "offline";
                    break;
            }
            firstState = false;
            string text = "ClaudeRemote bridge - " + label;
            if (s == BridgeState.Online && child != null && !SafeHasExited(child))
                text = text + " (pid " + child.Id + ")";
            if (text.Length > 63) text = text.Substring(0, 63);
            tray.Icon = IconFor(color);
            tray.Text = text;
            headerItem.Text = text;
            headerItem.ForeColor = color;
        }

        private static Icon IconFor(Color accent)
        {
            Icon cached;
            if (iconCache.TryGetValue(accent, out cached)) return cached;
            Icon made = MakeTrayIcon(accent);
            iconCache[accent] = made;
            return made;
        }

        private static Icon MakeTrayIcon(Color accent)
        {
            Bitmap bmp = new Bitmap(32, 32);
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                RectangleF rect = new RectangleF(1f, 1f, 30f, 30f);
                using (GraphicsPath path = RoundedRect(rect, 7f))
                using (LinearGradientBrush bg = new LinearGradientBrush(
                    rect, Color.FromArgb(23, 33, 52), Color.FromArgb(9, 15, 28), 45f))
                {
                    g.FillPath(bg, path);
                }
                using (Pen pen = new Pen(accent, 2.6f))
                {
                    pen.StartCap = LineCap.Round;
                    pen.EndCap = LineCap.Round;
                    float cx = 10f;
                    float cy = 24f;
                    g.DrawArc(pen, cx - 8f, cy - 8f, 16f, 16f, 270f, 90f);
                    g.DrawArc(pen, cx - 13f, cy - 13f, 26f, 26f, 270f, 90f);
                }
                using (SolidBrush dot = new SolidBrush(accent))
                {
                    g.FillEllipse(dot, 7.7f, 21.7f, 4.6f, 4.6f);
                }
            }
            IntPtr h = bmp.GetHicon();
            return Icon.FromHandle(h);
        }

        private static GraphicsPath RoundedRect(RectangleF r, float radius)
        {
            GraphicsPath path = new GraphicsPath();
            float d = radius * 2f;
            path.AddArc(r.X, r.Y, d, d, 180f, 90f);
            path.AddArc(r.Right - d, r.Y, d, d, 270f, 90f);
            path.AddArc(r.Right - d, r.Bottom - d, d, d, 0f, 90f);
            path.AddArc(r.X, r.Bottom - d, d, d, 90f, 90f);
            path.CloseFigure();
            return path;
        }

        // ---------- helpers ----------

        private static bool PortOpen()
        {
            TcpClient c = null;
            try
            {
                c = new TcpClient();
                IAsyncResult ar = c.BeginConnect("127.0.0.1", BridgePort, null, null);
                if (!ar.AsyncWaitHandle.WaitOne(400)) return false;
                c.EndConnect(ar);
                return true;
            }
            catch { return false; }
            finally { if (c != null) c.Close(); }
        }

        private static bool SafeHasExited(Process p)
        {
            try { return p.HasExited; }
            catch { return true; }
        }

        private static string FindNode()
        {
            string path = Environment.GetEnvironmentVariable("PATH");
            if (path != null)
            {
                foreach (string dir in path.Split(';'))
                {
                    string d = dir.Trim().Trim('"');
                    if (d.Length == 0) continue;
                    try
                    {
                        string candidate = Path.Combine(d, "node.exe");
                        if (File.Exists(candidate)) return candidate;
                    }
                    catch { }
                }
            }
            string[] known = new string[]
            {
                @"C:\Program Files\nodejs\node.exe",
                @"C:\Program Files (x86)\nodejs\node.exe"
            };
            foreach (string k in known)
                if (File.Exists(k)) return k;
            return null;
        }

        private string LoadRepoDir()
        {
            try
            {
                string overrideFile = Path.Combine(baseDir, "repo.txt");
                if (File.Exists(overrideFile))
                {
                    string t = File.ReadAllText(overrideFile).Trim();
                    if (t.Length > 0) return t;
                }
            }
            catch { }
            // The checkout's usual home: %USERPROFILE%\Documents\ClaudeRemote.
            // Put the real path in %LOCALAPPDATA%\ClaudeRemote\repo.txt when it
            // lives somewhere else.
            return Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments),
                "ClaudeRemote");
        }

        private string ReadRunArgs()
        {
            try
            {
                string f = Path.Combine(repoDir, "bridge", "run.args");
                if (File.Exists(f))
                {
                    string t = File.ReadAllText(f).Trim();
                    if (t.Length > 0) return t;
                }
            }
            catch { }
            return "--lan --tunnel --warp";
        }

        private static void RotateLog(string path, long limit)
        {
            try
            {
                if (File.Exists(path) && new FileInfo(path).Length > limit)
                    File.Move(path, path + ".1");
            }
            catch { }
        }

        private void AppendBridgeLog(string line)
        {
            try
            {
                lock (ioLock) File.AppendAllText(bridgeLog, line + "\r\n");
            }
            catch { }
        }

        private void LogTray(string message)
        {
            try
            {
                string line = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "  " + message + "\r\n";
                lock (ioLock) File.AppendAllText(trayLog, line);
            }
            catch { }
        }

        private void OpenWithNotepad(string path)
        {
            try
            {
                if (!File.Exists(path)) File.WriteAllText(path, "");
                Process.Start("notepad.exe", "\"" + path + "\"");
            }
            catch { }
        }

        // ---------- dark menu look ----------

        private sealed class DarkColorTable : ProfessionalColorTable
        {
            public override Color ToolStripDropDownBackground { get { return Color.FromArgb(15, 23, 42); } }
            public override Color MenuItemSelected { get { return Color.FromArgb(30, 41, 59); } }
            public override Color MenuItemSelectedGradientBegin { get { return Color.FromArgb(30, 41, 59); } }
            public override Color MenuItemSelectedGradientEnd { get { return Color.FromArgb(30, 41, 59); } }
            public override Color MenuItemBorder { get { return Color.FromArgb(51, 65, 85); } }
            public override Color MenuBorder { get { return Color.FromArgb(51, 65, 85); } }
            public override Color SeparatorDark { get { return Color.FromArgb(30, 41, 59); } }
            public override Color SeparatorLight { get { return Color.FromArgb(30, 41, 59); } }
            public override Color ImageMarginGradientBegin { get { return Color.FromArgb(15, 23, 42); } }
            public override Color ImageMarginGradientMiddle { get { return Color.FromArgb(15, 23, 42); } }
            public override Color ImageMarginGradientEnd { get { return Color.FromArgb(15, 23, 42); } }
        }

        private sealed class DarkRenderer : ToolStripProfessionalRenderer
        {
            public DarkRenderer() : base(new DarkColorTable()) { }

            protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e)
            {
                bool header = e.Item.Tag is string && (string)e.Item.Tag == "header";
                if (header) e.TextColor = e.Item.ForeColor;
                else if (!e.Item.Enabled) e.TextColor = Color.FromArgb(100, 116, 139);
                else e.TextColor = Color.FromArgb(226, 232, 240);
                base.OnRenderItemText(e);
            }

            protected override void OnRenderToolStripBorder(ToolStripRenderEventArgs e)
            {
                using (Pen p = new Pen(Color.FromArgb(51, 65, 85)))
                    e.Graphics.DrawRectangle(p, 0, 0, e.ToolStrip.Width - 1, e.ToolStrip.Height - 1);
            }
        }
    }
}
