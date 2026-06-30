# Corpus-Whatsapp-AI
Its a whatsapp AI with 0 API and for free if u wanna donate me u can UPI it to me on 9153044797@upi or pay as card
Ping me on my whatsapp number 
# Corpus - WhatsApp AI Bot
A smart WhatsApp bot with AI capabilities, self-healing, and multiple features.
## Features
- **Multi-AI Fallback** - 7 AI providers with automatic failover
- **Self-Healing** - Auto-fixes bugs using AI
- **Image Analysis** - AI-powered image captioning
- **Voice Messages** - Transcribes and responds
- **Web Search** - Searches the web for answers
- **Group Management** - Kick, ban, mute commands
- **Reminders** - Set timed reminders
- **Weather** - Get weather info
- **QR Codes** - Generate QR codes
- **Keyword Auto-Reply** - Respond to keywords
- **Anti-Link** - Auto-delete links in groups
## Prerequisites
- Node.js 18+
- Linux/macOS/Windows (PC)
- WhatsApp account
- API keys (see below)
## Setup
### 1. Clone/Copy Files
Copy the `wa-ai-bot` folder to your PC.
### 2. Install Dependencies
```bash
cd wa-ai-bot
npm install
```
### 3. Configure Environment
Edit `.env` file with your API keys:
```env
# Required - Get from modelrelay.ai or any OpenAI-compatible API
AI_BASE_URL=https://your-api-endpoint/v1
AI_API_KEY=your_api_key
AI_MODEL=your_model_name
# Owner WhatsApp number (without + sign)
OWNER_NUMBER=919000000000
# Optional - Moondream for image analysis (free tier available)
MOONDREAM_API_KEY=your_moondream_key
# Optional - Brave Search for faster web search (free: 2000/month)
BRAVE_SEARCH_KEY=your_brave_key
# Optional - Additional AI providers
AI_GROQ_KEY=your_groq_key
AI_OR_KEY=your_openrouter_key
```
### 4. Change Directory Paths
Before running, edit `bot.js` and change these paths to match your PC:
```javascript
// Line ~23 - Find and change these:
const SAFE_HOME = "/data/data/com.termux/files/home";  // CHANGE THIS
// Change to your home directory, e.g.:
const SAFE_HOME = process.env.HOME;  // Linux/Mac
// or for Windows:
const SAFE_HOME = "D:/Corpus";
```
Also update:
```javascript
// Line ~24
const DATA_DIR = path.join(SAFE_HOME, "AI/corpus/data");
// Change to where you want memory saved, e.g.:
const DATA_DIR = "D:/Corpus/AI/corpus/data";
```
### 5. Create Data Directories
```bash
mkdir -p AI/corpus/data
mkdir -p AI/corpus/voice
```
### 6. Run the Bot
```bash
node bot.js
```
### 7. Scan QR Code
- Scan the QR code displayed in terminal
- Bot connects automatically
## Commands
### Owner Commands (Private Chat)
| Command | Description |
|---------|-------------|
| `msg (person's Name) hello` | Send message to contact |
| `msg (Person's name) hi` | Send to another contact |
| `kick @user` | Remove from group |
| `ban @user` | Ban from group |
| `mute` | Lock group |
| `unmute` | Unlock group |
| `remind me in 5 mins to...` | Set reminder |
| `weather kolkata` | Get weather |
| `translate to spanish hello` | Translate |
| `qr hello world` | Generate QR |
| `download https://...` | Download file |
### Contact List
Edit `bot.js` line ~1554 to add your contacts:
```javascript
const contactMap = {
    'your contact': '1234567890',
    
};
```
### Automatic Responses
- **Images** - Analyzed automatically, AI describes content
- **Voice** - Transcribed and responded to
- **Keywords** - hello, hi, thanks, bye, etc.
## Project Structure
```
wa-ai-bot/
├── bot.js              # Main bot file
├── .env                # Environment variables (API keys)
├── package.json        # Dependencies
├── auth/               # WhatsApp session (don't delete)
└── backups/            # Bot backups
```
## API Keys Needed
### Required
1. **AI API** - Any OpenAI-compatible API
   - [ModelRelay](https://modelrelay.ai) (recommended)
   - [OpenRouter](https://openrouter.ai)
   - [Groq](https://console.groq.com)
### Optional (Enhances Features)
2. **Moondream API** - Image captioning
   - [Moondream](https://moondream.ai) (free tier)
3. **Brave Search** - Faster web search
   - [Brave Search API](https://brave.com/search/api/) (free: 2000/month)
## Running the Bot
```bash
# Run in foreground
node bot.js
# Run in background (Linux/Mac)
node bot.js &
# Run with PM2 (recommended for production)
npm install -g pm2
pm2 start bot.js --name corpus
pm2 save
pm2 startup
```
## Troubleshooting
### Bot not responding
- Check if bot is running: `ps aux | grep node`
- Restart: `pkill -f bot.js && node bot.js`
### AI errors
- Check API keys in `.env`
- Bot auto-retries with fallback providers
### Self-healing triggered
- Check logs for "FAIL:" messages
- Bot auto-fixes after 3 repeated failures
- Backups saved automatically
### WhatsApp disconnected
- Delete `auth/` folder
- Run `node bot.js` again
- Scan QR code
## Maintenance
### Backup
```bash
cp bot.js bot_backup_$(date +%Y%m%d).js
```
### Update Bot
Edit `bot.js` locally and restart.
## Directory Paths to Change
Before running on a new PC, search and replace these paths:
| Path | Line | Change To |
|------|------|----------|
| `/data/data/com.termux/files/home` | ~23 | `process.env.HOME` or your path |
| `AI/corpus/data` | ~24 | Your data directory |
| `AI/corpus/voice` | ~25 | Your voice directory |
| `wa-ai-bot/.env` | ~35 | Your `.env` location |
## Contact
Owner: 919475993373
