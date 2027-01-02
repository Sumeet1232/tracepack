This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.

## Project Description & Purpose

TracePack is a local-first debugging tool that converts a long, noisy stack trace into a smaller, relevant prompt for an AI assistant.

It:
1) Redacts secrets and connection strings from logs.
2) Removes framework/runtime noise from stack traces.
3) Matches stack frames to source files from an uploaded project folder.
4) Extracts only relevant line slices around each error.
5) Supports monorepo and workspace paths.
6) Generates XML or Markdown prompts for Claude, ChatGPT, or similar tools.
7) Estimates token usage and warns about large source files.
8) Processes everything in the browser, keeping source code and logs local.

Its purpose is to reduce token usage and improve AI debugging accuracy by sending only the code and trace context that are actually relevant.

TracePack recognizes JavaScript and .NET stack frames, Python tracebacks, and Go panic stacks. Python chained exceptions and Go goroutine boundaries are preserved; matching Python and Go framework frames are squashed together with their associated source or location lines.

Consecutive, exactly repeated frame cycles are shown once with a repetition count. Source locations are retained, and cycles do not cross exception, goroutine, or external-frame boundaries. There is no per-block frame cap.
