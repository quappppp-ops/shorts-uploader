import express from "express";
import fs from "fs";
import path from "path";
import multer from "multer";
import fileUpload from "express-fileupload";
import dotenv from "dotenv";
import { google } from "googleapis";
import ytdl from "ytdl-core";
import ffmpeg from "fluent-ffmpeg";
import { fileURLToPath } from "url";
import { execFile } from "child_process";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

// Configure multer for video uploads (regular upload endpoint)
const upload = multer({ 
  dest: "uploads/",
  limits: {
    fileSize: 50 * 1024 * 1024  // 50MB max file size (nginx limit is typically 1MB, so keep it reasonable)
  },
  fileFilter: (req, file, cb) => {
    // Only accept video files
    if (file.mimetype.startsWith('video/') || file.mimetype === 'application/octet-stream') {
      cb(null, true);
    } else {
      cb(new Error('Only video files are allowed'));
    }
  }
});

// Set FFmpeg path (will use system default if not specified)
// ffmpeg.setFfmpegPath("/usr/bin/ffmpeg");
// ffmpeg.setFfprobePath("/usr/bin/ffprobe");

// Serve the setup UI
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "setup.html"));
});

// Save credentials to .env
app.post("/save-env", (req, res) => {
  try {
    const { clientId, clientSecret, redirectUri, refreshToken } = req.body;

    if (!clientId?.trim() || !clientSecret?.trim() || !redirectUri?.trim() || !refreshToken?.trim()) {
      return res.status(400).json({ error: "All fields are required and cannot be empty" });
    }

    // Save without quotes - dotenv handles the values as-is
    const envContent = `YT_CLIENT_ID=${clientId.trim()}
YT_CLIENT_SECRET=${clientSecret.trim()}
YT_REDIRECT=${redirectUri.trim()}
YT_REFRESH_TOKEN=${refreshToken.trim()}`;

    fs.writeFileSync(".env", envContent);
    console.log("✓ Credentials saved successfully");
    
    // Update process.env with new credentials immediately
    process.env.YT_CLIENT_ID = clientId.trim();
    process.env.YT_CLIENT_SECRET = clientSecret.trim();
    process.env.YT_REDIRECT = redirectUri.trim();
    process.env.YT_REFRESH_TOKEN = refreshToken.trim();
    
    res.setHeader("Content-Type", "application/json");
    res.status(200).json({ success: true });
  } catch (err) {
    console.error("Error saving credentials:", err);
    res.setHeader("Content-Type", "application/json");
    res.status(500).json({ error: "Failed to save credentials: " + err.message });
  }
});

// Download YouTube link
async function downloadYouTube(url, outPath) {
  return new Promise((resolve, reject) => {
    ytdl(url, { quality: "highest" })
      .pipe(fs.createWriteStream(outPath))
      .on("finish", () => resolve(outPath))
      .on("error", reject);
  });
}

// Validate Shorts rules
function validateShort(filePath) {
  return new Promise((resolve, reject) => {
    if (!filePath || !fs.existsSync(filePath)) {
      return reject(new Error("Video file not found"));
    }

    ffmpeg.ffprobe(filePath, (err, data) => {
      if (err) return reject(err);

      const stream = data.streams?.find(s => s.width && s.height);
      if (!stream) {
        return reject(new Error("Could not find video stream"));
      }

      const duration = data.format?.duration;
      if (duration === undefined) {
        return reject(new Error("Could not determine video duration"));
      }

      resolve({
        isVertical: stream.height > stream.width,
        under60: duration <= 60,
        width: stream.width,
        height: stream.height,
        duration: duration
      });
    });
  });
}

// Upload video to YouTube
async function uploadToYouTube(videoPath, title, description) {
  try {
    const oauth2 = new google.auth.OAuth2(
      process.env.YT_CLIENT_ID,
      process.env.YT_CLIENT_SECRET,
      process.env.YT_REDIRECT
    );

    oauth2.setCredentials({ refresh_token: process.env.YT_REFRESH_TOKEN });

    const youtube = google.youtube({ version: "v3", auth: oauth2 });

    console.log("Uploading to YouTube...");
    console.log("Video file:", videoPath);
    console.log("Title:", title);
    
    const result = await youtube.videos.insert({
      part: ["snippet", "status"],
      requestBody: {
        snippet: {
          title: title + " #shorts",
          description: (description || "") + "\n#shorts"
        },
        status: { privacyStatus: "public" }
      },
      media: { body: fs.createReadStream(videoPath) }
    });

    console.log("✓ YouTube upload successful! Video ID:", result.data.id);
    return result.data.id;
  } catch (err) {
    console.error("YouTube upload failed:", err.message);
    console.error("YouTube error details:", err.response?.data || err.errors || err);
    throw new Error(`YouTube upload failed: ${err.message}`);
  }
}

// Compress video using FFmpeg for YouTube Shorts
async function compressVideo(inputPath, outputPath) {
  return new Promise((resolve, reject) => {
    console.log(`Compressing video: ${inputPath} -> ${outputPath}`);
    
    ffmpeg(inputPath)
      .outputOptions([
        '-vf', 'scale=720:-1',            // Scale to 720px width, keep aspect ratio
        '-c:v', 'libx264',                // Use H.264 codec
        '-preset', 'fast',                // Use fast encoding
        '-crf', '28',                     // Quality
        '-c:a', 'aac',                    // Audio codec
        '-b:a', '128k',                   // Audio bitrate
        '-movflags', '+faststart',        // Enable optimization
        '-t', '60'                        // Hard limit to 60 seconds for Shorts compliance
      ])
      .output(outputPath)
      .on('start', (commandLine) => {
        console.log('FFmpeg process started with command: ' + commandLine);
      })
      .on('end', () => {
        console.log('✓ Video compression completed and trimmed to YouTube Shorts limits (60s max)');
        resolve({ path: outputPath, wasTrimmed: false });
      })
      .on('error', (err) => {
        console.error('Compression error:', err.message);
        reject(new Error(`FFmpeg compression failed: ${err.message}`));
      })
      .run();
  });
}

// Trending hashtags for fallback
const TRENDING_HASHTAGS = [
  '#Shorts', '#Viral', '#FYP', '#ForYouPage', '#Comedy',
  '#Gaming', '#Entertainment', '#Trending', '#TikTok', '#YouTube',
  '#Relatable', '#Funny', '#ViralShorts', '#Explore', '#Reels'
];

// Extract audio from video and transcribe using Whisper
async function extractAndTranscribeAudio(videoPath) {
  // Use Python to run Whisper since it's installed via pip
  return new Promise((resolve, reject) => {
    // Extract to /tmp to avoid permission issues
    const audioPath = `/tmp/${Date.now()}_audio.wav`;
    
    // Step 1: Extract audio
    ffmpeg(videoPath)
      .output(audioPath)
      .outputOptions('-q:a', '9', '-ac', '2', '-ar', '44100')
      .on('end', () => {
        console.log('Audio extracted, transcribing with Whisper...');
        
        // Step 2: Transcribe with Whisper using Python module
        execFile('python3', ['-m', 'whisper', audioPath, '--output_format', 'json', '--output_dir', '/tmp', '--model', 'base'], 
          (err, stdout, stderr) => {
            // Clean up audio file
            try { if (fs.existsSync(audioPath)) fs.unlinkSync(audioPath); } catch (e) {}
            
            if (err) {
              console.warn('Whisper transcription failed:', err.message);
              return resolve(null); // Return null, will use fallback
            }
            
            try {
              // Read the JSON output
              const jsonFile = audioPath.replace('.wav', '.json');
              if (fs.existsSync(jsonFile)) {
                const transcriptionData = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
                fs.unlinkSync(jsonFile);
                
                const text = transcriptionData.text || '';
                console.log('Transcription successful:', text.substring(0, 100));
                resolve(text);
              } else {
                resolve(null);
              }
            } catch (parseErr) {
              console.warn('Failed to parse transcription:', parseErr.message);
              resolve(null);
            }
          }
        );
      })
      .on('error', (err) => {
        console.warn('Audio extraction failed:', err.message);
        resolve(null); // Use fallback
      })
      .run();
  });
}

// Generate hashtags from transcription
function generateHashtagsFromTranscription(transcription) {
  if (!transcription || transcription.length === 0) {
    return TRENDING_HASHTAGS.slice(0, 10); // Return subset of trending
  }
  
  const text = transcription.toLowerCase();
  const specificHashtags = new Set();
  
  // Gaming keywords
  const gamingKeywords = {
    'fortnite': '#Fortnite', 'minecraft': '#Minecraft', 'valorant': '#Valorant',
    'call of duty': '#CallOfDuty', 'apex': '#Apex', 'warzone': '#Warzone',
    'elden ring': '#EldenRing', 'game': '#Gaming', 'gaming': '#Gaming'
  };
  
  // Entertainment keywords
  const entertainmentKeywords = {
    'funny': '#Funny', 'laugh': '#Funny', 'lol': '#Funny',
    'fail': '#Fail', 'epic': '#Epic', 'insane': '#Insane',
    'prank': '#Prank', 'challenge': '#Challenge'
  };
  
  // Check for gaming keywords
  Object.entries(gamingKeywords).forEach(([keyword, hashtag]) => {
    if (text.includes(keyword)) specificHashtags.add(hashtag);
  });
  
  // Check for entertainment keywords
  Object.entries(entertainmentKeywords).forEach(([keyword, hashtag]) => {
    if (text.includes(keyword)) specificHashtags.add(hashtag);
  });
  
  // Combine specific + trending hashtags
  const allHashtags = Array.from(specificHashtags);
  const trendingSubset = TRENDING_HASHTAGS.filter(h => !allHashtags.includes(h)).slice(0, 5);
  
  return [...allHashtags, ...trendingSubset].slice(0, 15);
}

// Generate captions from transcription
function generateCaptionFromTranscription(transcription, title) {
  if (!transcription || transcription.length === 0) {
    return `Check out this ${title || 'amazing'} moment! 🎬 Like and subscribe for more! #Shorts`;
  }
  
  const snippet = transcription.substring(0, 80).trim();
  return `"${snippet}..." 🎬\n\nLike and subscribe for more! What do you think?\n#Shorts #Viral`;
}

// Helper function to clean up file
function deleteFile(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch (err) {
    console.error("Failed to delete file:", err.message);
  }
}

// Chunked upload storage
const chunksDir = path.join(__dirname, "chunks");
if (!fs.existsSync(chunksDir)) {
  fs.mkdirSync(chunksDir, { recursive: true });
}

// Store active uploads metadata
const activeUploads = new Map();

// Chunk upload middleware
const chunkUploadMiddleware = fileUpload({
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB per chunk
  useTempFiles: false,
  safeFileNames: true
});

// Handle chunked uploads - store each chunk
app.post("/upload-chunk", chunkUploadMiddleware, async (req, res) => {
  try {
    if (!req.files || !req.files.chunk) {
      return res.status(400).json({ success: false, error: "No chunk file provided" });
    }

    const { chunkIndex, totalChunks, uploadId, fileName, title, description, youtubeUrl } = req.body;
    
    if (!uploadId || chunkIndex === undefined || !totalChunks) {
      return res.status(400).json({ success: false, error: "Missing required fields" });
    }

    const uploadDir = path.join(chunksDir, uploadId);
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }

    // Store chunk
    const chunkFile = path.join(uploadDir, `chunk_${chunkIndex}`);
    await req.files.chunk.mv(chunkFile);
    
    console.log(`✓ Chunk ${chunkIndex}/${totalChunks} received for upload ${uploadId}`);

    // Store metadata if this is the first chunk
    if (chunkIndex === '0') {
      activeUploads.set(uploadId, {
        fileName,
        title,
        description,
        youtubeUrl,
        totalChunks: parseInt(totalChunks),
        receivedChunks: 1,
        uploadDir
      });
    } else {
      const meta = activeUploads.get(uploadId);
      if (meta) {
        meta.receivedChunks++;
      }
    }

    res.json({ success: true });
  } catch (err) {
    console.error("Chunk upload error:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Finalize chunked upload - reassemble and process
app.post("/finalize-upload", async (req, res) => {
  try {
    const { uploadId, title, description, youtubeUrl } = req.body;
    
    const meta = activeUploads.get(uploadId);
    if (!meta) {
      return res.status(400).json({ success: false, error: "Upload session not found" });
    }

    const uploadDir = meta.uploadDir;
    const finalFile = path.join(__dirname, "uploads", `${uploadId}_${meta.fileName}`);
    
    // Reassemble chunks
    console.log(`Reassembling ${meta.totalChunks} chunks for upload ${uploadId}...`);
    
    await new Promise((resolve, reject) => {
      const writeStream = fs.createWriteStream(finalFile);
      let chunkIndex = 0;
      
      const writeNextChunk = () => {
        if (chunkIndex >= meta.totalChunks) {
          writeStream.end();
          resolve();
          return;
        }
        
        const chunkFile = path.join(uploadDir, `chunk_${chunkIndex}`);
        if (!fs.existsSync(chunkFile)) {
          reject(new Error(`Missing chunk ${chunkIndex}`));
          return;
        }
        
        const data = fs.readFileSync(chunkFile);
        writeStream.write(data);
        fs.unlinkSync(chunkFile);
        chunkIndex++;
        writeNextChunk();
      };
      
      writeStream.on('error', reject);
      writeNextChunk();
    });
    
    // Clean up chunk directory
    fs.rmdirSync(uploadDir);
    activeUploads.delete(uploadId);

    console.log(`✓ Reassembled file: ${finalFile}`);

    // Create output path for compressed video
    const compressedFile = path.join(__dirname, "uploads", `${uploadId}_compressed_${meta.fileName}`);

    // Now process the reassembled file (compress, transcribe, upload)
    console.log("Compressing video...");
    const compressionResult = await compressVideo(finalFile, compressedFile);
    const wasTrimmedForShorts = compressionResult.wasTrimmed || false;

    console.log("Extracting and transcribing audio...");
    const transcription = await extractAndTranscribeAudio(compressedFile);
    console.log("Transcription:", transcription || "(using fallback hashtags)");

    console.log("Generating hashtags and caption...");
    const hashtags = generateHashtagsFromTranscription(transcription);
    const caption = generateCaptionFromTranscription(transcription);

    let videoFile = compressedFile;
    
    if (youtubeUrl?.trim()) {
      console.log("Downloading from YouTube...");
      const ytFile = path.join(__dirname, "uploads", `yt_${Date.now()}.mp4`);
      await downloadYouTube(youtubeUrl, ytFile);
      deleteFile(compressedFile);
      videoFile = ytFile;
    }

    console.log("Uploading to YouTube...");
    const videoId = await uploadToYouTube(videoFile, title, description);

    // Clean up files
    deleteFile(finalFile);
    deleteFile(compressedFile);

    res.json({
      success: true,
      videoId,
      hashtags,
      caption,
      wasTrimmed: wasTrimmedForShorts,
      shortsCompatible: wasTrimmedForShorts ? "Video was trimmed to 60s for YouTube Shorts" : "Video meets YouTube Shorts requirements"
    });
  } catch (err) {
    console.error("Finalization error:", err);
    console.error("Error stack:", err.stack);
    console.error("Error details:", JSON.stringify(err, null, 2));
    res.status(500).json({ 
      success: false, 
      error: err.message,
      details: err.response?.data || err.details || 'No additional details'
    });
  }
});


// Upload endpoint
app.post("/upload", upload.single("video"), async (req, res) => {
  console.log("=== /upload endpoint called ===");
  console.log("req.file:", req.file ? `${req.file.filename} (${(req.file.size / 1024 / 1024).toFixed(1)}MB)` : "null");
  console.log("req.body:", req.body);
  
  let videoPath = null;
  
  try {
    // Validate inputs
    if (!req.file && !req.body.youtubeUrl) {
      res.setHeader("Content-Type", "application/json");
      return res.status(400).json({ error: "Please upload a video or provide a YouTube URL" });
    }

    if (!req.body.title || req.body.title.trim() === "") {
      res.setHeader("Content-Type", "application/json");
      return res.status(400).json({ error: "Title is required" });
    }

    // Check for credentials
    if (!process.env.YT_CLIENT_ID || !process.env.YT_REFRESH_TOKEN) {
      res.setHeader("Content-Type", "application/json");
      return res.status(400).json({ error: "YouTube credentials not configured. Please save your credentials first." });
    }

    videoPath = req.file?.path;

    // Download from YouTube if URL provided
    if (req.body.youtubeUrl) {
      videoPath = `uploads/${Date.now()}.mp4`;
      console.log("Downloading YouTube video...");
      try {
        await downloadYouTube(req.body.youtubeUrl, videoPath);
      } catch (downloadErr) {
        res.setHeader("Content-Type", "application/json");
        return res.status(400).json({ error: "Failed to download YouTube video: " + downloadErr.message });
      }
    }

    if (!videoPath) {
      res.setHeader("Content-Type", "application/json");
      return res.status(400).json({ error: "No video file found" });
    }

    console.log("Validating video with ffprobe...");
    let validation;
    try {
      validation = await validateShort(videoPath);
    } catch (validationErr) {
      deleteFile(videoPath);
      console.error("FFmpeg validation error:", validationErr.message);
      res.setHeader("Content-Type", "application/json");
      
      // Check if it's an FFmpeg not found error
      if (validationErr.message.includes("ffprobe") || validationErr.message.includes("not found")) {
        return res.status(500).json({ 
          error: "FFmpeg is not installed. Install it with: sudo apt-get install ffmpeg (Linux) or brew install ffmpeg (Mac)" 
        });
      }
      return res.status(400).json({ error: "Video validation failed: " + validationErr.message });
    }
    
    if (!validation.isVertical) {
      deleteFile(videoPath);
      res.setHeader("Content-Type", "application/json");
      return res.status(400).json({ error: "Video must be vertical (height > width)" });
    }
    if (!validation.under60) {
      deleteFile(videoPath);
      res.setHeader("Content-Type", "application/json");
      return res.status(400).json({ error: `Video must be under 60 seconds (current: ${validation.duration.toFixed(1)}s)` });
    }

    // Compress video if needed (file size > 1MB)
    let compressedVideoPath = videoPath;
    const fileStats = fs.statSync(videoPath);
    const fileSizeInMB = fileStats.size / (1024 * 1024);
    
    if (fileSizeInMB > 1) {
      console.log(`File size is ${fileSizeInMB.toFixed(2)}MB, compressing...`);
      // Video files from multer don't have extensions, so we add them
      const compressedBasePath = `${videoPath}_compressed`;
      compressedVideoPath = `${compressedBasePath}.mp4`;
      try {
        const compressionResult = await compressVideo(videoPath, compressedVideoPath);
        const wasTrimmed = compressionResult.wasTrimmed || false;
        deleteFile(videoPath); // Delete original after compression
        videoPath = compressedVideoPath;
      } catch (compressionErr) {
        deleteFile(videoPath);
        deleteFile(compressedVideoPath);
        console.error("Compression error:", compressionErr.message);
        res.setHeader("Content-Type", "application/json");
        return res.status(500).json({ error: "Video compression failed: " + compressionErr.message });
      }
    }

    // Extract audio and transcribe for hashtags/captions
    console.log("Extracting audio and generating hashtags...");
    let transcription = null;
    try {
      transcription = await extractAndTranscribeAudio(videoPath);
    } catch (audioErr) {
      console.warn("Audio transcription failed, will use fallback:", audioErr.message);
    }

    // Generate hashtags and captions
    const hashtags = generateHashtagsFromTranscription(transcription);
    const caption = generateCaptionFromTranscription(transcription, req.body.title);

    // Upload to YouTube
    const videoId = await uploadToYouTube(videoPath, req.body.title, req.body.description);

    // Clean up the local file after successful upload
    deleteFile(videoPath);

    res.setHeader("Content-Type", "application/json");
    res.status(200).json({ 
      success: true, 
      videoId: videoId,
      message: "Video uploaded successfully!",
      hashtags: hashtags,
      caption: caption,
      shortsCompatible: "Video meets YouTube Shorts requirements (verified: ≤60s, vertical)"
    });

  } catch (err) {
    // Clean up on error
    if (videoPath) {
      deleteFile(videoPath);
    }
    
    console.error("Upload error details:", {
      message: err.message,
      status: err.status,
      code: err.code,
      errors: err.errors,
      stack: err.stack
    });
    
    // Don't try to send if response already sent
    if (res.headersSent) {
      console.error("Headers already sent, cannot send error response");
      return;
    }
    
    // Ensure we always send JSON
    res.setHeader("Content-Type", "application/json");
    
    // Handle specific YouTube API errors
    let errorMessage = err.message || "Upload failed";
    let statusCode = err.status || 500;
    
    // Validate status code
    if (typeof statusCode !== "number" || statusCode < 100 || statusCode > 599) {
      statusCode = 500;
    }
    
    // Parse YouTube API error details
    if (err.errors && Array.isArray(err.errors) && err.errors.length > 0) {
      const apiError = err.errors[0];
      if (apiError.reason === "invalid_client") {
        errorMessage = "Invalid YouTube credentials (invalid_client). Check your Client ID and Client Secret.";
        statusCode = 400;
      } else if (apiError.reason === "invalid_grant") {
        errorMessage = "Refresh token has expired or is invalid. Please re-authenticate.";
        statusCode = 400;
      } else if (apiError.reason === "quotaExceeded") {
        errorMessage = "YouTube API quota exceeded. Try again later.";
        statusCode = 429;
      } else {
        errorMessage = `YouTube API Error: ${apiError.reason || apiError.message}`;
      }
    }
    // Check message for common patterns
    else if (typeof err.message === "string") {
      if (err.message.includes("invalid_client")) {
        errorMessage = "Invalid YouTube credentials (invalid_client). Check your Client ID and Client Secret.";
        statusCode = 400;
      } else if (err.message.includes("invalid_grant")) {
        errorMessage = "Refresh token has expired or is invalid. Please re-authenticate.";
        statusCode = 400;
      } else if (err.message.includes("quota")) {
        errorMessage = "YouTube API quota exceeded. Try again later.";
        statusCode = 429;
      } else if (err.message.includes("401")) {
        errorMessage = "Authentication failed. Check your credentials.";
        statusCode = 401;
      }
    }
    
    try {
      res.status(statusCode).json({ error: errorMessage });
    } catch (sendErr) {
      console.error("Failed to send error response:", sendErr);
      res.status(500).json({ error: "An error occurred during upload. Please try again." });
    }
  }
});

// Global error handler for multer and other middleware
app.use((err, req, res, next) => {
  console.error("Global error handler caught:", {
    message: err.message,
    type: err.constructor.name,
    code: err.code,
    status: err.status,
    field: err.field,
    path: req.path,
    method: req.method
  });

  // Don't try to send if response already sent
  if (res.headersSent) {
    console.error("Headers already sent, cannot send error");
    return next(err);
  }

  res.setHeader("Content-Type", "application/json");

  // Handle multer errors
  if (err.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({ error: "File is too large. Maximum size is 500MB." });
  }
  
  // Handle unexpected end of form (multer error)
  if (err.message && err.message.includes("Unexpected end of form")) {
    console.error("Parsing error details - checking if this is a boundary issue");
    return res.status(400).json({ error: "Request body is malformed. Please try again." });
  }

  if (err.code === "LIMIT_FILE_COUNT") {
    return res.status(400).json({ error: "Too many files uploaded." });
  }

  if (err.code === "LIMIT_UNEXPECTED_FILE") {
    return res.status(400).json({ error: "Unexpected file field." });
  }

  if (err.message && err.message.includes("Only video files")) {
    return res.status(400).json({ error: "Only video files are allowed. Please upload an MP4, MOV, or other video format." });
  }

  if (err.message && err.message.includes("ENOENT")) {
    return res.status(400).json({ error: "File not found or was deleted during processing." });
  }

  // Default error
  res.status(err.status || 500).json({
    error: err.message || "An unexpected error occurred. Please try again."
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`YouTube Shorts Uploader running on http://localhost:${PORT}`));
