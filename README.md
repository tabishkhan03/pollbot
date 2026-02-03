# WhatsApp Poll Automation Bot 🤖

This is a Node.js bot that automates the creation and sending of native WhatsApp polls to a specific group or channel. It is designed to run in "One-Shot" mode, making it perfect for system schedulers like `launchd` or `crontab`.

## 🚀 Getting Started

### 1. Installation
Clone the repository and install dependencies:
```bash
npm install
```

### 2. Configuration
Copy the template file to create your local config:
```bash
cp config.template.js config.js
```
Open `config.js` and fill in:
- `groupName`: The exact name of your WhatsApp group or channel.
- `pollQuestion`: The question you want to ask.
- `pollOptions`: Up to 12 options for the poll.

### 3. Run and Authenticate
Run the bot with the `--now` flag to send the poll immediately:
```bash
node index.js --now
```
A QR code will appear. Scan it with your phone (WhatsApp > Linked Devices). Your session will be saved in the `sessions/` folder for future runs.

---

## 📅 Automation (macOS)

### Option 1: Using `launchd` (Recommended)
This is the native Mac way. It can wake your computer to run the script.
1. Create your local plist from the template:
   ```bash
   cp com.whatsapp.pollbot.plist.template com.whatsapp.pollbot.plist
   ```
2. Open `com.whatsapp.pollbot.plist` and replace all `/FULL/PATH/TO/YOUR/` placeholders with your actual absolute paths.
3. Copy the file to your LaunchAgents:
   ```bash
   cp com.whatsapp.pollbot.plist ~/Library/LaunchAgents/
   ```
4. Load the task:
   ```bash
   launchctl load ~/Library/LaunchAgents/com.whatsapp.pollbot.plist
   ```

### Option 2: Using `pmset` (Scheduled Wake)
Since modern macOS is aggressive about sleeping, use this to wake your Mac 2 minutes before the poll (e.g., Friday at 12:43 PM):
```bash
sudo pmset repeat wakeorpoweron F 12:43:00
```

### Option 3: Using `crontab`
```bash
# Open crontab
crontab -e

# Add this line (replace with your real paths)
45 12 * * 5 /usr/local/bin/node /path/to/whatsapp-poll-bot/index.js --now >> /path/to/whatsapp-poll-bot/bot.log 2>&1
```

---

## 🔒 Security & Privacy
- **`config.js`**: Ignored by git. Keep your group names private.
- **`sessions/`**: Ignored by git. Contains your login tokens. **Never share this folder.**
- **`config.template.js`**: Safe to share or check into GitHub.

## 🛠️ Troubleshooting
- **Reset Authentication:** If you want to log in with a different account or start fresh, run:
  ```bash
  rm -rf sessions/ .wwebjs_cache/
  ```
- **Browser Lock Error:** The script automatically clears old browser locks (`SingletonLock`) on startup.
- **Chat Not Found:** Ensure the group/channel name in `config.js` matches WhatsApp **exactly** (case-sensitive, check for emojis/spaces).
- **Sleep Issues:** Check the "Battery & Lid Warning" in the full walkthrough for why your Mac might skip a run while unplugged.

---

*Created with love for automations.*
