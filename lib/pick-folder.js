// Opens this computer's own "choose a folder" window. Resolves to the path, or "" if cancelled.
import { execFile } from "node:child_process";

const WIN = `
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false; Opacity = 0; StartPosition = 'CenterScreen' }
$owner.Show(); $owner.Activate()
$d = New-Object System.Windows.Forms.FolderBrowserDialog -Property @{ Description = 'Choose the project folder'; SelectedPath = [string]$env:AC_START }
if ($d.ShowDialog($owner) -eq 'OK') { [Console]::Write($d.SelectedPath) }
$owner.Close()`;

let open = null;
export function pickFolder(start = "") {
  const [cmd, args] = process.platform === "win32" ? ["powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(WIN, "utf16le").toString("base64")]]
    : process.platform === "darwin" ? ["osascript", ["-e", 'POSIX path of (choose folder with prompt "Choose the project folder")']]
    : ["zenity", ["--file-selection", "--directory", "--title=Choose the project folder"]];
  open ??= new Promise((resolve, reject) => {
    execFile(cmd, args, { env: { ...process.env, AC_START: start }, encoding: "utf8", windowsHide: true }, (err, out) => {
      open = null;
      if (err && (err.code === "ENOENT" || process.platform === "win32")) return reject(new Error("Couldn't open the folder window. Type the path instead."));
      resolve(out.trim());
    });
  });
  return open;
}
