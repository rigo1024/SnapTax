# SnapTax

## Project Overview

I built SnapTax to solve a real problem for my dad by replacing the time-consuming process of sorting paper receipts and invoices by hand. The project is significant because it combines practical software development with automation, OCR, AI-assisted parsing, secure login, and tax-focused reporting in one application. It also gave me experience designing a tool around an actual user’s workflow instead of building something only for a class assignment. The project reflects the kind of work I want to keep doing: using technology to simplify repetitive tasks and turn messy information into something useful.

## What SnapTax Does

SnapTax allows users to upload receipt photos or PDF invoices and automatically organize the information into tax-ready expense records.

Key features include:

- Uploading JPG, PNG, HEIC, and PDF receipts
- Camera-based receipt capture from a phone
- Local OCR processing with Tesseract.js
- Local PDF parsing with unpdf
- Google Gemini fallback for difficult receipts
- Receipt and invoice categorization
- IRS Schedule C expense categories
- Duplicate receipt detection
- Tax-year filtering
- CSV and printable report exports
- Original receipt inspection and editing
- Secure login and persistent receipt storage
- Local-only processing mode when AI is not needed

## Technology Used

- React 19
- TypeScript
- Vite
- Tailwind CSS
- Node.js
- Express
- Tesseract.js
- unpdf
- Google Gemini API

## Demo Login

A demo login is available so classmates and the instructor can review the project without using any personal tax information.

**Username:** admin  
**Password:** SnapTax2026!

This demo login should only be used with sample or test data. The public repository should not contain real receipts, tax records, personal information, production credentials, or private financial data.

## Running the Project Locally

### 1. Install dependencies

```bash
npm install
```

### 2. Configure environment variables

Copy:

```bash
.env.example
```

to:

```bash
.env
```

Add a Google Gemini API key if you want to use the AI fallback:

```bash
GEMINI_API_KEY=your_api_key_here
```

The application can also operate in local mode without a Gemini API key.

### 3. Start the development server

```bash
npm run dev
```

The application will run locally at:

```text
http://localhost:3000
```

### 4. Production Build

```bash
npm run build
npm start
```

## Privacy and Security

SnapTax was designed for handling financial documents, so privacy was an important part of the project. Receipt images are processed locally whenever possible, and uploaded images have location-related EXIF metadata removed before upload. The repository does not contain real tax documents, passwords used for personal accounts, API keys, or personally identifiable financial information.

## Project Context

I originally created SnapTax for my dad because organizing receipts and invoices for taxes had become a repetitive manual process. The goal was not just to scan receipts, but to create a workflow where uploaded documents could be reviewed, corrected, categorized, and turned into useful tax reports.

One part of the project I am especially proud of is the local-first processing design. The application attempts to read receipts and PDFs locally before using an AI service, which reduces unnecessary API usage while still providing a fallback for difficult documents.

## Possible Future Improvements

Future improvements could include:

- Expanded tax categories
- Improved handwritten receipt recognition
- Additional reporting options
- Cloud synchronization
- Multi-user support
- Additional duplicate-detection improvements
- More advanced expense analytics
