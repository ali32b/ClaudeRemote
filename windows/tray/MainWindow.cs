// The ClaudeRemote dashboard: bridge status, phone pairing (same Wi-Fi or
// through the tunnel), and the tray's settings, all in one dark window.
//
// Clicking the tray icon opens this window; the tray also owns one singleton
// instance, so "--pair" only needs to nudge it (see TrayContext). The window
// reads live data straight from the bridge on loopback:
//   GET /pair/link?net=lan|tunnel -> { ok, name, link, lanLink, tunnelLink,
//                                        pairRemote, expiresInMs, redeemsLeft }
//   GET /pair/qr.png?net=...       -> PNG of the same link
// Both endpoints are loopback-only; the tunnel ticket only exists when the
// operator enabled --pair-remote and the tunnel is actually up.

using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Net;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace ClaudeRemoteTray
{
    /// <summary>What the tray exposes to the dashboard window.</summary>
    internal interface IBridgeHost
    {
        BridgeState State { get; }
        string MachineName { get; }
        string LanUrl { get; }
        string TunnelUrl { get; }
        string ProcessLine { get; }
        bool StartWithWindows { get; set; }
        bool RemotePairing { get; set; }
        // Push is set up here, once. The bridge hands the app config to a
        // paired phone; the service-account key never leaves this computer.
        string StateDir { get; }
        string PushKeyPath { get; }
        bool PushReady { get; }
        bool PushConfigured { get; }
        int PushDevices { get; }
        string PushProject { get; }
        bool PushSending { get; set; }
        string RepoDir { get; }
        string BridgeLog { get; }
        string BaseDir { get; }
        void RequestRestart();
        void RequestStop();
        void RequestStart();
    }

    internal sealed class MainWindow : Form
    {
        private const string LinkUrl = "http://127.0.0.1:8787/pair/link";
        private const string QrUrl = "http://127.0.0.1:8787/pair/qr.png";
        private const string QrPlaceholderText =
            "The bridge is not running.\r\nStart it from this window, then press Refresh.";

        // Palette — deep navy, one mint accent, slate text.
        private static readonly Color Bg = Color.FromArgb(7, 13, 24);
        private static readonly Color Card = Color.FromArgb(15, 26, 43);
        private static readonly Color CardBorder = Color.FromArgb(29, 42, 62);
        private static readonly Color TextMain = Color.FromArgb(230, 237, 247);
        private static readonly Color TextMuted = Color.FromArgb(143, 161, 184);
        private static readonly Color TextFaint = Color.FromArgb(92, 111, 136);
        private static readonly Color Accent = Color.FromArgb(52, 211, 153);
        private static readonly Color AccentDark = Color.FromArgb(6, 42, 31);
        private static readonly Color LinkBlue = Color.FromArgb(125, 211, 252);
        private static readonly Color Slot = Color.FromArgb(30, 42, 62);

        private readonly IBridgeHost host;

        private readonly StatusPill pill;
        private readonly Label machineValue;
        private readonly Label lanValue;
        private readonly Label tunnelValue;
        private readonly Label procValue;
        private readonly Button restartBtn;
        private readonly Button stopBtn;
        private readonly Button logBtn;
        private readonly Switch autostartSwitch;
        private readonly Switch remoteSwitch;
        private readonly Label repoPathValue;

        private readonly Switch pushSendSwitch;
        private readonly Label pushStateValue;
        private readonly Label pushConfigValue;
        private readonly Label pushKeyValue;
        private readonly Label pushDevicesValue;
        private readonly Button attachConfigBtn;
        private readonly Button attachKeyBtn;

        private readonly Button segLan;
        private readonly Button segRemote;
        private readonly PictureBox qrBox;
        private readonly Label qrPlaceholder;
        private readonly TextBox linkBox;
        private readonly Label pairFooter;
        private readonly Label calloutText;
        private readonly Button calloutBtn;
        private readonly Button copyBtn;
        private readonly Button openBtn;
        private readonly Button refreshBtn;

        private readonly System.Windows.Forms.Timer tick;
        private readonly System.Windows.Forms.Timer pairTimer;

        private bool netRemote;
        private string currentLink;
        private bool loadingPair;
        private bool closing;

        [System.Runtime.InteropServices.DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr,
            ref int attrValue, int attrSize);

        public MainWindow(IBridgeHost host)
        {
            this.host = host;

            Text = "ClaudeRemote";
            ClientSize = new Size(1260, 672);
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            MinimizeBox = true;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Bg;
            ForeColor = TextMain;
            Font = new Font("Segoe UI", 9.5f, FontStyle.Regular, GraphicsUnit.Point);
            KeyPreview = true;
            KeyDown += delegate(object s, KeyEventArgs e)
            {
                if (e.KeyCode == Keys.Escape) Close();
            };
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); }
            catch { }
            FormClosed += delegate { closing = true; tick.Stop(); pairTimer.Stop(); };

            // ----- header -----
            Label title = new Label();
            title.Text = "ClaudeRemote";
            title.Font = new Font("Segoe UI Semibold", 20f, FontStyle.Regular, GraphicsUnit.Point);
            title.ForeColor = TextMain;
            title.AutoSize = true;
            title.Location = new Point(28, 20);
            Controls.Add(title);

            Label subtitle = new Label();
            subtitle.Text = "The bridge on this computer";
            subtitle.Font = new Font("Segoe UI", 9f, FontStyle.Regular, GraphicsUnit.Point);
            subtitle.ForeColor = TextMuted;
            subtitle.AutoSize = true;
            subtitle.Location = new Point(30, 55);
            Controls.Add(subtitle);

            pill = new StatusPill();
            pill.Location = new Point(1260 - 28 - 150, 30);
            Controls.Add(pill);

            // ----- status card -----
            RoundedPanel statusCard = CardAt(28, 88, 380, 240);
            SectionTitle(statusCard, "Bridge", 16, 12);

            restartBtn = MakeButton(statusCard, "Restart", 130, 12, 96, false);
            restartBtn.Click += delegate { host.RequestRestart(); };
            stopBtn = MakeButton(statusCard, "Stop", 234, 12, 62, false);
            stopBtn.Click += delegate
            {
                if (host.State == BridgeState.Stopped) host.RequestStart();
                else host.RequestStop();
            };
            logBtn = MakeButton(statusCard, "Log", 304, 12, 62, false);
            logBtn.Click += delegate { OpenWithNotepad(host.BridgeLog); };

            AddStat(statusCard, 46, "This computer", out machineValue);
            AddStat(statusCard, 88, "On this network", out lanValue);
            AddStat(statusCard, 130, "From anywhere", out tunnelValue);
            AddStat(statusCard, 172, "Process", out procValue);
            procValue.ForeColor = TextFaint;

            // ----- settings card -----
            RoundedPanel settingsCard = CardAt(28, 344, 380, 264);
            SectionTitle(settingsCard, "Settings", 16, 12);

            Label autostartLabel = RowLabel(settingsCard, 52, "Start with Windows",
                "Launch the tray when you sign in.");
            autostartSwitch = new Switch();
            autostartSwitch.Location = new Point(320, 48);
            settingsCard.Controls.Add(autostartSwitch);
            autostartSwitch.Toggled += delegate
            {
                host.StartWithWindows = autostartSwitch.On;
                autostartLabel.Enabled = autostartSwitch.On;
            };

            Label remoteLabel = RowLabel(settingsCard, 100, "Pair from anywhere",
                "Lets a phone on another network scan the ticket.\r\nRestarts the bridge.");
            remoteSwitch = new Switch();
            remoteSwitch.Location = new Point(320, 96);
            settingsCard.Controls.Add(remoteSwitch);
            remoteSwitch.Toggled += delegate
            {
                bool on = remoteSwitch.On;
                host.RemotePairing = on;
                if (host.State != BridgeState.Stopped) host.RequestRestart();
                SchedulePairReload(6000);
            };

            Line(settingsCard, 152);

            Label repoLabel = new Label();
            repoLabel.Text = "Repo folder";
            repoLabel.Font = new Font("Segoe UI", 9f, FontStyle.Regular, GraphicsUnit.Point);
            repoLabel.ForeColor = TextMuted;
            repoLabel.Location = new Point(20, 164);
            repoLabel.AutoSize = true;
            settingsCard.Controls.Add(repoLabel);

            repoPathValue = new Label();
            repoPathValue.Text = host.RepoDir;
            repoPathValue.Font = new Font("Consolas", 8.5f, FontStyle.Regular, GraphicsUnit.Point);
            repoPathValue.ForeColor = TextFaint;
            repoPathValue.Location = new Point(20, 184);
            repoPathValue.AutoSize = true;
            settingsCard.Controls.Add(repoPathValue);

            Button folderBtn = MakeButton(settingsCard, "Open folder", 20, 210, 110, false);
            folderBtn.Click += delegate
            {
                try { Process.Start("explorer.exe", "\"" + host.BaseDir + "\""); }
                catch { }
            };
            Button bridgeLogBtn = MakeButton(settingsCard, "Open bridge log", 138, 210, 140, false);
            bridgeLogBtn.Click += delegate { OpenWithNotepad(host.BridgeLog); };

            // ----- push card -----
            RoundedPanel pushCard = CardAt(428, 88, 380, 556);
            SectionTitle(pushCard, "Instant push", 20, 12);

            Label pushHint = new Label();
            pushHint.Text = "Set up once here. Phones pull this config themselves - " +
                "nothing to paste in the app.";
            pushHint.Font = new Font("Segoe UI", 8.75f, FontStyle.Regular, GraphicsUnit.Point);
            pushHint.ForeColor = TextMuted;
            pushHint.Location = new Point(20, 42);
            pushHint.Size = new Size(340, 34);
            pushCard.Controls.Add(pushHint);

            pushStateValue = new Label();
            pushStateValue.Font = new Font("Segoe UI Semibold", 10f, FontStyle.Regular, GraphicsUnit.Point);
            pushStateValue.ForeColor = TextMuted;
            pushStateValue.Location = new Point(20, 84);
            pushStateValue.Size = new Size(340, 20);
            pushCard.Controls.Add(pushStateValue);

            PushFileRow(pushCard, 112, "App config",
                "google-services.json. Not a secret: every phone receives it over the encrypted channel.",
                out pushConfigValue, out attachConfigBtn);
            attachConfigBtn.Click += delegate { AttachPushFile(false); };

            PushFileRow(pushCard, 200, "Service key",
                "Firebase admin key. It never leaves this computer.",
                out pushKeyValue, out attachKeyBtn);
            attachKeyBtn.Click += delegate { AttachPushFile(true); };

            Line(pushCard, 292);

            Label sendLabel = RowLabel(pushCard, 304, "Send from this computer",
                "Turns push off without detaching either file.\r\nRestarts the bridge.");
            pushSendSwitch = new Switch();
            pushSendSwitch.Location = new Point(320, 300);
            pushCard.Controls.Add(pushSendSwitch);
            pushSendSwitch.Toggled += delegate
            {
                host.PushSending = pushSendSwitch.On;
                if (host.State != BridgeState.Stopped) host.RequestRestart();
                RefreshPush();
            };

            Line(pushCard, 364);

            Label devicesCaption = new Label();
            devicesCaption.Text = "Phones registered";
            devicesCaption.Font = new Font("Segoe UI", 8.5f, FontStyle.Regular, GraphicsUnit.Point);
            devicesCaption.ForeColor = TextFaint;
            devicesCaption.AutoSize = true;
            devicesCaption.Location = new Point(20, 376);
            pushCard.Controls.Add(devicesCaption);

            pushDevicesValue = new Label();
            pushDevicesValue.Font = new Font("Consolas", 9f, FontStyle.Regular, GraphicsUnit.Point);
            pushDevicesValue.ForeColor = TextMain;
            pushDevicesValue.Location = new Point(20, 394);
            pushDevicesValue.Size = new Size(340, 18);
            pushCard.Controls.Add(pushDevicesValue);

            Line(pushCard, 430);

            Label pushNote = new Label();
            pushNote.Text = "The app config is safe to share - it ships inside every APK. " +
                "The service key is a password: keep it on this computer, and never " +
                "commit it to the repo.";
            pushNote.Font = new Font("Segoe UI", 8.25f, FontStyle.Regular, GraphicsUnit.Point);
            pushNote.ForeColor = TextFaint;
            pushNote.Location = new Point(20, 444);
            pushNote.Size = new Size(340, 54);
            pushCard.Controls.Add(pushNote);

            Button pushFolderBtn = MakeButton(pushCard, "Open settings folder", 20, 510, 150, false);
            pushFolderBtn.Click += delegate
            {
                try { Process.Start("explorer.exe", "\"" + host.StateDir + "\""); }
                catch { }
            };

            Label version = new Label();
            version.Text = "ClaudeRemote 0.6.12  |  MIT  |  pair over LAN or the tunnel";
            version.Font = new Font("Segoe UI", 8.5f, FontStyle.Regular, GraphicsUnit.Point);
            version.ForeColor = TextFaint;
            version.Location = new Point(28, 624);
            version.AutoSize = true;
            Controls.Add(version);

            // ----- pairing card -----
            RoundedPanel pairCard = CardAt(828, 88, 404, 556);
            SectionTitle(pairCard, "Pair a phone", 20, 12);

            Label hint = new Label();
            hint.Text = "Scan the code with the phone camera - the link below it works too.";
            hint.Font = new Font("Segoe UI", 8.75f, FontStyle.Regular, GraphicsUnit.Point);
            hint.ForeColor = TextMuted;
            hint.Location = new Point(20, 42);
            hint.Size = new Size(364, 20);
            pairCard.Controls.Add(hint);

            segLan = SegButton(pairCard, "Same Wi-Fi", 20, 70, 176, true);
            segRemote = SegButton(pairCard, "Anywhere", 208, 70, 176, false);
            segLan.Click += delegate { SelectNet(false); };
            segRemote.Click += delegate { SelectNet(true); };

            RoundedPanel qrPanel = new RoundedPanel();
            qrPanel.Radius = 10;
            qrPanel.CardColor = Color.White;
            qrPanel.BorderColor = Color.White;
            qrPanel.Location = new Point(62, 112);
            qrPanel.Size = new Size(280, 280);
            pairCard.Controls.Add(qrPanel);

            qrBox = new PictureBox();
            qrBox.Location = new Point(12, 12);
            qrBox.Size = new Size(256, 256);
            qrBox.BackColor = Color.White;
            qrBox.SizeMode = PictureBoxSizeMode.Zoom;
            qrPanel.Controls.Add(qrBox);

            qrPlaceholder = new Label();
            qrPlaceholder.Location = new Point(62, 112);
            qrPlaceholder.Size = new Size(280, 280);
            qrPlaceholder.BackColor = Card;
            qrPlaceholder.ForeColor = TextMuted;
            qrPlaceholder.TextAlign = ContentAlignment.MiddleCenter;
            qrPlaceholder.Text = QrPlaceholderText;
            pairCard.Controls.Add(qrPlaceholder);
            qrPlaceholder.Visible = false;
            qrPlaceholder.BringToFront();

            linkBox = new TextBox();
            linkBox.Location = new Point(20, 406);
            linkBox.Size = new Size(364, 26);
            linkBox.ReadOnly = true;
            linkBox.BorderStyle = BorderStyle.FixedSingle;
            linkBox.BackColor = Color.FromArgb(9, 16, 30);
            linkBox.ForeColor = LinkBlue;
            linkBox.Font = new Font("Consolas", 8.75f, FontStyle.Regular, GraphicsUnit.Point);
            pairCard.Controls.Add(linkBox);

            copyBtn = MakeButton(pairCard, "Copy link", 20, 440, 96, true);
            copyBtn.Click += delegate { CopyLink(); };
            openBtn = MakeButton(pairCard, "Open pair page", 124, 440, 132, false);
            openBtn.Click += delegate { OpenLink(); };
            refreshBtn = MakeButton(pairCard, "Refresh", 264, 440, 120, false);
            refreshBtn.Click += delegate { ReloadPair(); };

            pairFooter = new Label();
            pairFooter.Font = new Font("Segoe UI", 8.5f, FontStyle.Regular, GraphicsUnit.Point);
            pairFooter.ForeColor = TextFaint;
            pairFooter.Location = new Point(20, 484);
            pairFooter.Size = new Size(364, 18);
            pairCard.Controls.Add(pairFooter);

            calloutText = new Label();
            calloutText.Font = new Font("Segoe UI", 8.5f, FontStyle.Regular, GraphicsUnit.Point);
            calloutText.ForeColor = Color.FromArgb(251, 191, 36);
            calloutText.Location = new Point(20, 508);
            calloutText.Size = new Size(268, 40);
            pairCard.Controls.Add(calloutText);

            calloutBtn = MakeButton(pairCard, "Turn on", 300, 512, 84, true);
            calloutBtn.Visible = false;
            calloutBtn.Click += delegate
            {
                remoteSwitch.SetOnSilent(true);
                host.RemotePairing = true;
                if (host.State != BridgeState.Stopped) host.RequestRestart();
                SchedulePairReload(6000);
            };

            // ----- timing -----
            tick = new System.Windows.Forms.Timer();
            tick.Interval = 1000;
            tick.Tick += delegate { Tick(); };
            tick.Start();

            pairTimer = new System.Windows.Forms.Timer();
            pairTimer.Interval = 45000;
            pairTimer.Tick += delegate { ReloadPair(); };
            pairTimer.Start();

            Shown += delegate { LoadSettings(); Tick(); ReloadPair(); };
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            try
            {
                int on = 1;
                DwmSetWindowAttribute(Handle, 20, ref on, sizeof(int));
            }
            catch { }
        }

        // ---------- layout helpers ----------

        private RoundedPanel CardAt(int x, int y, int w, int h)
        {
            RoundedPanel p = new RoundedPanel();
            p.Location = new Point(x, y);
            p.Size = new Size(w, h);
            Controls.Add(p);
            return p;
        }

        private static void SectionTitle(RoundedPanel card, string text, int x, int y)
        {
            Label l = new Label();
            l.Text = text;
            l.Font = new Font("Segoe UI Semibold", 11.5f, FontStyle.Regular, GraphicsUnit.Point);
            l.ForeColor = TextMain;
            l.AutoSize = true;
            l.Location = new Point(x, y);
            card.Controls.Add(l);
        }

        private static void AddStat(RoundedPanel card, int y, string caption,
            out Label value)
        {
            Label c = new Label();
            c.Text = caption;
            c.Font = new Font("Segoe UI", 8.5f, FontStyle.Regular, GraphicsUnit.Point);
            c.ForeColor = TextFaint;
            c.AutoSize = true;
            c.Location = new Point(20, y);
            card.Controls.Add(c);

            value = new Label();
            value.Font = new Font("Consolas", 9.5f, FontStyle.Regular, GraphicsUnit.Point);
            value.ForeColor = TextMain;
            value.Location = new Point(20, y + 16);
            value.Size = new Size(340, 20);
            card.Controls.Add(value);
        }

        private static Label RowLabel(RoundedPanel card, int y, string text, string sub)
        {
            Label l = new Label();
            l.Text = text;
            l.Font = new Font("Segoe UI Semibold", 9.5f, FontStyle.Regular, GraphicsUnit.Point);
            l.ForeColor = TextMain;
            l.AutoSize = true;
            l.Location = new Point(20, y);
            card.Controls.Add(l);

            Label s = new Label();
            s.Text = sub;
            s.Font = new Font("Segoe UI", 8f, FontStyle.Regular, GraphicsUnit.Point);
            s.ForeColor = TextFaint;
            s.AutoSize = true;
            s.Location = new Point(20, y + 20);
            card.Controls.Add(s);
            return l;
        }

        // A push file row: title, one-line explanation, attached/missing, and
        // the button that opens the picker.
        private void PushFileRow(RoundedPanel card, int y, string title, string sub,
            out Label value, out Button button)
        {
            Label t = new Label();
            t.Text = title;
            t.Font = new Font("Segoe UI Semibold", 9.5f, FontStyle.Regular, GraphicsUnit.Point);
            t.ForeColor = TextMain;
            t.AutoSize = true;
            t.Location = new Point(20, y);
            card.Controls.Add(t);

            Label s = new Label();
            s.Text = sub;
            s.Font = new Font("Segoe UI", 8f, FontStyle.Regular, GraphicsUnit.Point);
            s.ForeColor = TextFaint;
            s.Location = new Point(20, y + 20);
            s.Size = new Size(250, 34);
            card.Controls.Add(s);

            value = new Label();
            value.Font = new Font("Consolas", 8.5f, FontStyle.Regular, GraphicsUnit.Point);
            value.ForeColor = TextMuted;
            value.Location = new Point(20, y + 58);
            value.Size = new Size(250, 18);
            card.Controls.Add(value);

            button = MakeButton(card, "Attach...", 280, y + 14, 80, false);
        }

        private static void Line(RoundedPanel card, int y)
        {
            Panel line = new Panel();
            line.Location = new Point(20, y);
            line.Size = new Size(340, 1);
            line.BackColor = Color.FromArgb(29, 42, 62);
            card.Controls.Add(line);
        }

        private Button MakeButton(RoundedPanel parent, string text, int x, int y,
            int width, bool accent)
        {
            Button b = new Button();
            b.Text = text;
            b.Location = new Point(x, y);
            b.Size = new Size(width, 30);
            b.FlatStyle = FlatStyle.Flat;
            b.FlatAppearance.BorderSize = 1;
            b.UseVisualStyleBackColor = false;
            b.Font = new Font("Segoe UI", 8.75f, FontStyle.Regular, GraphicsUnit.Point);
            if (accent)
            {
                b.BackColor = Accent;
                b.ForeColor = AccentDark;
                b.FlatAppearance.BorderColor = Accent;
                b.FlatAppearance.MouseOverBackColor = Color.FromArgb(94, 234, 174);
            }
            else
            {
                b.BackColor = Slot;
                b.ForeColor = TextMain;
                b.FlatAppearance.BorderColor = Color.FromArgb(51, 66, 92);
                b.FlatAppearance.MouseOverBackColor = Color.FromArgb(43, 58, 82);
            }
            parent.Controls.Add(b);
            return b;
        }

        private static Button SegButton(RoundedPanel parent, string text, int x, int y,
            int width, bool active)
        {
            Button b = new Button();
            b.Text = text;
            b.Location = new Point(x, y);
            b.Size = new Size(width, 30);
            b.FlatStyle = FlatStyle.Flat;
            b.FlatAppearance.BorderSize = 0;
            b.UseVisualStyleBackColor = false;
            b.Font = new Font("Segoe UI", 9f, FontStyle.Regular, GraphicsUnit.Point);
            parent.Controls.Add(b);
            StyleSeg(b, active);
            return b;
        }

        private static void StyleSeg(Button b, bool active)
        {
            if (active)
            {
                b.BackColor = Color.FromArgb(16, 44, 36);
                b.ForeColor = Accent;
            }
            else
            {
                b.BackColor = Color.FromArgb(23, 33, 51);
                b.ForeColor = TextMuted;
            }
            b.Invalidate();
        }

        private static void OpenWithNotepad(string path)
        {
            try
            {
                if (!File.Exists(path)) File.WriteAllText(path, "");
                Process.Start("notepad.exe", "\"" + path + "\"");
            }
            catch { }
        }

        // ---------- live status ----------

        private void LoadSettings()
        {
            autostartSwitch.SetOnSilent(host.StartWithWindows);
            remoteSwitch.SetOnSilent(host.RemotePairing);
            repoPathValue.Text = host.RepoDir;
            RefreshPush();
        }

        // ---------- push ----------

        private void RefreshPush()
        {
            bool key = host.PushReady;
            bool config = host.PushConfigured;
            string project = host.PushProject;
            int devices = host.PushDevices;
            Color amber = Color.FromArgb(251, 191, 36);

            if (key && config && host.PushSending)
            {
                pushStateValue.Text = project != null ? "On - project " + project : "On";
                pushStateValue.ForeColor = Accent;
            }
            else if (key && config)
            {
                pushStateValue.Text = "Detached - sending is off";
                pushStateValue.ForeColor = amber;
            }
            else
            {
                pushStateValue.Text = "Off - attach the missing file below";
                pushStateValue.ForeColor = amber;
            }

            pushConfigValue.Text = config ? "attached" : "missing";
            pushConfigValue.ForeColor = config ? Accent : TextFaint;
            attachConfigBtn.Text = config ? "Replace..." : "Attach...";

            pushKeyValue.Text = key ? "attached" : "missing";
            pushKeyValue.ForeColor = key ? Accent : TextFaint;
            attachKeyBtn.Text = key ? "Replace..." : "Attach...";

            pushDevicesValue.Text = devices == 0
                ? "none yet - connect the phone app once"
                : devices + (devices == 1 ? " phone" : " phones");
            pushDevicesValue.ForeColor = devices > 0 ? TextMain : TextFaint;

            pushSendSwitch.SetOnSilent(host.PushSending);
        }

        private void AttachPushFile(bool serviceKey)
        {
            using (OpenFileDialog dialog = new OpenFileDialog())
            {
                dialog.Title = serviceKey
                    ? "Choose the Firebase service-account key"
                    : "Choose google-services.json";
                dialog.Filter = "JSON files (*.json)|*.json|All files (*.*)|*.*";
                if (dialog.ShowDialog(this) != DialogResult.OK) return;
                try
                {
                    string raw = File.ReadAllText(dialog.FileName);
                    if (serviceKey && raw.IndexOf("\"service_account\"") < 0)
                    {
                        MessageBox.Show(this,
                            "That file is not a service-account key. In the Firebase " +
                            "console, open Project settings > Service accounts and " +
                            "generate a new private key.",
                            "ClaudeRemote");
                        return;
                    }
                    if (!serviceKey && raw.IndexOf("\"project_info\"") < 0)
                    {
                        MessageBox.Show(this,
                            "That file is not a google-services.json. Download it in " +
                            "the Firebase console: Project settings > Your apps > Android.",
                            "ClaudeRemote");
                        return;
                    }
                    string target = serviceKey
                        ? host.PushKeyPath
                        : Path.Combine(host.StateDir, "google-services.json");
                    Directory.CreateDirectory(Path.GetDirectoryName(target));
                    File.Copy(dialog.FileName, target, true);
                    // The bridge reads both files when it starts.
                    if (host.State != BridgeState.Stopped) host.RequestRestart();
                    RefreshPush();
                }
                catch (Exception ex)
                {
                    MessageBox.Show(this, "Could not attach that file: " + ex.Message,
                        "ClaudeRemote");
                }
            }
        }

        private void Tick()
        {
            if (closing || IsDisposed) return;
            pill.Set(host.State);
            machineValue.Text = host.MachineName;
            lanValue.Text = host.LanUrl;
            tunnelValue.Text = host.TunnelUrl ?? "Tunnel is starting...";
            procValue.Text = host.ProcessLine;
            bool stopped = host.State == BridgeState.Stopped;
            stopBtn.Text = stopped ? "Start" : "Stop";
            RefreshPush();
        }

        // ---------- pairing ----------

        private void SelectNet(bool remote)
        {
            if (netRemote == remote) return;
            netRemote = remote;
            StyleSeg(segLan, !remote);
            StyleSeg(segRemote, remote);
            ReloadPair();
        }

        private void SchedulePairReload(int ms)
        {
            System.Windows.Forms.Timer oneShot = new System.Windows.Forms.Timer();
            oneShot.Interval = ms;
            oneShot.Tick += delegate
            {
                oneShot.Stop();
                oneShot.Dispose();
                ReloadPair();
            };
            oneShot.Start();
        }

        private void ReloadPair()
        {
            if (loadingPair || closing) return;
            loadingPair = true;
            refreshBtn.Enabled = false;
            string net = netRemote ? "?net=tunnel" : "";
            Thread t = new Thread(delegate()
            {
                LoadResult r = new LoadResult();
                try
                {
                    using (WebClient wc = new WebClient())
                    {
                        wc.Proxy = null;
                        wc.Headers["Cache-Control"] = "no-store";
                        string json = wc.DownloadString(LinkUrl + net);
                        Match link = Regex.Match(json, "\"link\"\\s*:\\s*\"([^\"]+)\"");
                        if (link.Success) r.Link = link.Groups[1].Value;
                        Match name = Regex.Match(json, "\"name\"\\s*:\\s*\"([^\"]*)\"");
                        if (name.Success) r.Name = name.Groups[1].Value;
                        Match lan = Regex.Match(json, "\"lanLink\"\\s*:\\s*\"([^\"]+)\"");
                        if (lan.Success) r.LanLink = lan.Groups[1].Value;
                        Match tunnel = Regex.Match(json, "\"tunnelLink\"\\s*:\\s*\"([^\"]+)\"");
                        if (tunnel.Success) r.TunnelLink = tunnel.Groups[1].Value;
                        Match remote = Regex.Match(json, "\"pairRemote\"\\s*:\\s*(true|false)");
                        if (remote.Success) r.PairRemote = remote.Groups[1].Value == "true";
                        Match expires = Regex.Match(json, "\"expiresInMs\"\\s*:\\s*(\\d+)");
                        if (expires.Success)
                            r.ExpiresMs = long.Parse(expires.Groups[1].Value);
                        Match left = Regex.Match(json, "\"redeemsLeft\"\\s*:\\s*(\\d+)");
                        if (left.Success)
                            r.RedeemsLeft = int.Parse(left.Groups[1].Value);
                        if (r.Link != null)
                        {
                            byte[] png = wc.DownloadData(QrUrl + net);
                            using (MemoryStream ms = new MemoryStream(png))
                            using (Image tmp = Image.FromStream(ms))
                            {
                                r.Qr = new Bitmap(tmp);
                            }
                        }
                    }
                }
                catch (Exception ex)
                {
                    r.Error = ex.Message;
                }
                try
                {
                    if (!IsDisposed && !closing)
                        BeginInvoke((MethodInvoker)delegate { ApplyPair(r); });
                }
                catch { }
            });
            t.IsBackground = true;
            t.Start();
        }

        private sealed class LoadResult
        {
            public string Link;
            public string Name;
            public string LanLink;
            public string TunnelLink;
            public bool PairRemote;
            public string Error;
            public Image Qr;
            public long ExpiresMs;
            public int RedeemsLeft;
        }

        private void ApplyPair(LoadResult r)
        {
            loadingPair = false;
            if (IsDisposed) return;
            refreshBtn.Enabled = true;

            if (r.Link == null)
            {
                currentLink = null;
                linkBox.Text = "";
                qrBox.Visible = false;
                qrPlaceholder.Visible = true;
                copyBtn.Enabled = false;
                openBtn.Enabled = false;
                pairFooter.Text = r.Error != null
                    ? "Bridge: " + r.Error
                    : "Bridge: not running";
                calloutText.Text = "";
                calloutBtn.Visible = false;
                return;
            }

            currentLink = r.Link;
            qrBox.Visible = true;
            qrPlaceholder.Visible = false;
            copyBtn.Enabled = true;
            openBtn.Enabled = true;

            if (r.Qr != null && qrBox.Image == null) qrBox.Image = r.Qr;
            linkBox.Text = r.Link;

            int minutes = (int)Math.Ceiling(r.ExpiresMs / 60000.0);
            pairFooter.Text = "This computer: " + r.Name + "  |  expires in "
                + minutes + " min  |  " + r.RedeemsLeft + " of 5 phones left";

            // Guidance when "Anywhere" cannot actually be used yet.
            if (netRemote)
            {
                if (!r.PairRemote)
                {
                    calloutText.Text = "Pairing from another network is off. Turn it on "
                        + "here; the bridge restarts.";
                    calloutBtn.Visible = true;
                }
                else if (r.TunnelLink == null)
                {
                    calloutText.Text = "The tunnel is starting up. Give it a few "
                        + "seconds, then press Refresh.";
                    calloutBtn.Visible = false;
                }
                else
                {
                    calloutText.Text = "";
                    calloutBtn.Visible = false;
                }
            }
            else
            {
                calloutText.Text = "";
                calloutBtn.Visible = false;
            }
        }

        private void CopyLink()
        {
            if (currentLink == null) return;
            try
            {
                Clipboard.SetText(currentLink);
                pairFooter.Text = "Link copied.";
            }
            catch { }
        }

        private void OpenLink()
        {
            if (currentLink == null) return;
            try { Process.Start(currentLink); }
            catch { }
        }
    }

    /// <summary>Card with rounded corners and a hairline border.</summary>
    internal sealed class RoundedPanel : Panel
    {
        public int Radius = 14;
        public Color CardColor = Color.FromArgb(15, 26, 43);
        public Color BorderColor = Color.FromArgb(29, 42, 62);

        public RoundedPanel()
        {
            SetStyle(ControlStyles.AllPaintingInWmPaint
                | ControlStyles.OptimizedDoubleBuffer
                | ControlStyles.UserPaint
                | ControlStyles.ResizeRedraw, true);
            // Children inherit the card color; the corners show the window
            // background because OnPaintBackground always clears to it.
            BackColor = Color.FromArgb(15, 26, 43);
        }

        protected override void OnPaintBackground(PaintEventArgs e)
        {
            e.Graphics.Clear(Color.FromArgb(7, 13, 24));
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            using (GraphicsPath path = RoundedRect(
                new Rectangle(0, 0, Width - 1, Height - 1), Radius))
            {
                using (SolidBrush fill = new SolidBrush(CardColor))
                    g.FillPath(fill, path);
                using (Pen pen = new Pen(BorderColor, 1f))
                    g.DrawPath(pen, path);
            }
        }

        private static GraphicsPath RoundedRect(Rectangle r, int radius)
        {
            GraphicsPath path = new GraphicsPath();
            int d = radius * 2;
            path.AddArc(r.X, r.Y, d, d, 180f, 90f);
            path.AddArc(r.Right - d, r.Y, d, d, 270f, 90f);
            path.AddArc(r.Right - d, r.Bottom - d, d, d, 0f, 90f);
            path.AddArc(r.X, r.Bottom - d, d, d, 90f, 90f);
            path.CloseFigure();
            return path;
        }
    }

    /// <summary>Status capsule: tinted pill with a dot and a label.</summary>
    internal sealed class StatusPill : Control
    {
        private Color stateColor = Color.FromArgb(245, 158, 11);
        private string stateLabel = "starting";

        public StatusPill()
        {
            Size = new Size(150, 32);
            SetStyle(ControlStyles.AllPaintingInWmPaint
                | ControlStyles.OptimizedDoubleBuffer
                | ControlStyles.UserPaint, true);
        }

        public void Set(BridgeState s)
        {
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
            if (color != stateColor || label != stateLabel)
            {
                stateColor = color;
                stateLabel = label;
                Invalidate();
            }
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            using (GraphicsPath path = new GraphicsPath())
            {
                int d = Height;
                path.AddArc(0, 0, d, d, 180f, 90f);
                path.AddArc(Width - d, 0, d, d, 270f, 90f);
                path.AddArc(Width - d, Height - d, d, d, 0f, 90f);
                path.AddArc(0, Height - d, d, d, 90f, 90f);
                path.CloseFigure();
                using (SolidBrush bg = new SolidBrush(Color.FromArgb(30, stateColor)))
                    g.FillPath(bg, path);
                using (Pen border = new Pen(Color.FromArgb(70, stateColor)))
                    g.DrawPath(border, path);
            }
            using (SolidBrush dot = new SolidBrush(stateColor))
                g.FillEllipse(dot, 14, Height / 2 - 4, 8, 8);
            using (SolidBrush text = new SolidBrush(Color.FromArgb(226, 232, 240)))
            {
                g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
                using (Font f = new Font("Segoe UI", 9f, FontStyle.Regular, GraphicsUnit.Point))
                {
                    SizeF sz = g.MeasureString(stateLabel, f);
                    g.DrawString(stateLabel, f, text, 30, (Height - sz.Height) / 2f);
                }
            }
        }
    }

    /// <summary>Pill toggle switch.</summary>
    internal sealed class Switch : Control
    {
        private bool on;

        public bool On
        {
            get { return on; }
        }

        public event EventHandler Toggled;

        public Switch()
        {
            Size = new Size(44, 24);
            Cursor = Cursors.Hand;
            SetStyle(ControlStyles.AllPaintingInWmPaint
                | ControlStyles.OptimizedDoubleBuffer
                | ControlStyles.UserPaint, true);
        }

        public void SetOnSilent(bool value)
        {
            if (on == value) return;
            on = value;
            Invalidate();
        }

        protected override void OnClick(EventArgs e)
        {
            base.OnClick(e);
            on = !on;
            Invalidate();
            EventHandler h = Toggled;
            if (h != null) h(this, EventArgs.Empty);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            int r = Height - 2;
            using (GraphicsPath path = new GraphicsPath())
            {
                path.AddArc(1, 1, r, r, 180f, 90f);
                path.AddArc(Width - r - 1, 1, r, r, 270f, 90f);
                path.AddArc(Width - r - 1, Height - r - 1, r, r, 0f, 90f);
                path.AddArc(1, Height - r - 1, r, r, 90f, 90f);
                path.CloseFigure();
                using (SolidBrush track = new SolidBrush(on
                    ? Color.FromArgb(52, 211, 153) : Color.FromArgb(34, 48, 74)))
                    g.FillPath(track, path);
                using (Pen border = new Pen(on
                    ? Color.FromArgb(52, 211, 153) : Color.FromArgb(51, 66, 92)))
                    g.DrawPath(border, path);
            }
            int knob = Height - 8;
            int x = on ? Width - knob - 4 : 4;
            using (SolidBrush k = new SolidBrush(Color.FromArgb(230, 237, 247)))
                g.FillEllipse(k, x, 4, knob, knob);
        }
    }
}
