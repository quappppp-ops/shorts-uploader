# YouTube Shorts Uploader - Troubleshooting Guide

## Error: "invalid_client"

**What it means:** Your YouTube API credentials (Client ID and/or Client Secret) are invalid or don't match a real OAuth 2.0 credential in Google Cloud.

**How to fix:**

### Step 1: Clear Invalid Credentials
```bash
# From the shorts-setup directory:
rm .env
```

Or manually clear the contents if you want to restart the server.

### Step 2: Get Fresh YouTube API Credentials

#### A. Create a Google Cloud Project
1. Go to [Google Cloud Console](https://console.cloud.google.com)
2. Click on the project dropdown at the top
3. Click "New Project"
4. Enter a name (e.g., "YouTube Shorts Uploader")
5. Click "Create"
6. Wait for the project to be created (may take a few minutes)

#### B. Enable YouTube Data API v3
1. In Google Cloud Console, search for "YouTube Data API v3" in the search bar
2. Click on "YouTube Data API v3"
3. Click "Enable"
4. Wait for it to be enabled

#### C. Create OAuth 2.0 Credentials
1. Go to "APIs & Services" → "Credentials"
2. Click "Create Credentials" → "OAuth 2.0 Client ID"
3. If prompted to create a consent screen first:
   - Click "Create Consent Screen"
   - Select "External"
   - Fill in the form:
     - **App name:** "YouTube Shorts Uploader"
     - **User support email:** Your email
     - **Developer contact:** Your email
   - Click "Save and Continue"
   - Skip the scopes section, click "Save and Continue"
   - Review and click "Back to Dashboard"
4. Back in the Credentials page, click "Create Credentials" → "OAuth 2.0 Client ID" again
5. Select "Web application"
6. Under "Authorized redirect URIs", add:
   - `http://localhost:3000/oauth2callback`
7. Click "Create"
8. Copy your **Client ID** and **Client Secret** - you'll need these

#### D. Get Your Refresh Token

1. Go to [Google OAuth 2.0 Playground](https://developers.google.com/oauthplayground)
2. In the top-right corner, click the settings icon ⚙️
3. Check "Use your own OAuth credentials"
4. Paste your **Client ID** and **Client Secret** from Step C
5. On the left side, search for "YouTube Data API v3"
6. Click on it and select all the scopes (or at minimum: `https://www.googleapis.com/auth/youtube.upload`)
7. Click "Authorize APIs"
8. You'll be redirected to sign in to your Google account - do that
9. Click "Allow" to grant permissions
10. Back on the Playground page, click "Exchange authorization code for tokens"
11. Copy the **Refresh token** from the response

### Step 3: Save Your Credentials in the Uploader

1. Navigate to http://localhost:3000
2. Fill in the form:
   - **Client ID:** Paste from Step C
   - **Client Secret:** Paste from Step C
   - **Redirect URI:** `http://localhost:3000/oauth2callback` (should be pre-filled)
   - **Refresh Token:** Paste from Step D
3. Click "Save Credentials"
4. You should see: "✓ Credentials saved successfully!"

### Step 4: Test the Upload

1. Create a short vertical video (9:16 aspect ratio, max 60 seconds)
2. Upload it through the app
3. It should now work!

---

## Other Common Errors

### Error: "invalid_grant"
**Meaning:** Your refresh token has expired or is invalid

**Solution:** Follow Step D above to get a fresh refresh token from the OAuth Playground

### Error: "quotaExceeded" or "Quota exceeded"
**Meaning:** You've hit the YouTube API quota limit

**Solutions:**
- Wait 24 hours for the quota to reset
- Upgrade your Google Cloud project to a paid account for higher limits
- Check your quota at: Google Cloud Console → APIs & Services → Quotas

### Error: "Video must be vertical"
**Meaning:** Your video is landscape or square, not vertical

**Solution:** The video must be taller than it is wide (9:16 aspect ratio is recommended for YouTube Shorts)

### Error: "Video must be under 60 seconds"
**Meaning:** Your video is too long

**Solution:** Trim your video to be 60 seconds or less

### Error: "FFmpeg is not installed"
**Meaning:** The app can't validate your video properties

**Solution:** FFmpeg is already installed, but if you see this:
```bash
sudo apt-get install -y ffmpeg
```

### Server Crashes / "Server returned invalid response"
**Meaning:** Something unexpected happened on the server

**Solutions:**
1. Check the server console for error messages
2. Ensure all credentials were saved correctly
3. Restart the server:
```bash
# Kill the server (Ctrl+C or kill the process)
# Then restart:
cd /workspaces/shorts-uploader/shorts-uploader/shorts-setup
node server.js
```

---

## How to Get Help

1. **Check the server console** - When you encounter an error, look at the terminal where you started the server. It often has helpful debug information.

2. **Verify credentials** - Make sure your credentials are correct by checking the `.env` file:
```bash
cat /workspaces/shorts-uploader/shorts-uploader/shorts-setup/.env
```

3. **Test endpoint** - Test if the server is responding:
```bash
curl http://localhost:3000
```

---

## Advanced: Checking Your Credentials

To verify your credentials are correct without uploading a video:

```bash
cd /workspaces/shorts-uploader/shorts-uploader/shorts-setup

# Check what's in your .env file
cat .env

# Test saving new credentials from command line
curl -X POST http://localhost:3000/save-env \
  -H "Content-Type: application/json" \
  -d '{
    "clientId": "YOUR_CLIENT_ID",
    "clientSecret": "YOUR_CLIENT_SECRET",
    "redirectUri": "http://localhost:3000/oauth2callback",
    "refreshToken": "YOUR_REFRESH_TOKEN"
  }'
```

---

## Security Notes

⚠️ **Important:** Your `.env` file contains sensitive credentials!

- Never commit `.env` to version control (git)
- Never share your `.env` file with anyone
- Never post your credentials online
- The app stores credentials locally only
- Credentials are only used to authenticate with YouTube API

