# Gouda for GitHub

A Chrome extension, which Brave and other Chromium browsers run too, that adds Gouda to GitHub's pull requests: **Review in Gouda** (or **Open in Gouda** on your own) in a pull request's header, and Gouda's mark beside each one in a list.

Each opens a `gouda://pull/<owner>/<repo>/<number>` link. Gouda shows the pull request's worktree, in Reviews when it's someone else's, and checks one out first when there's none. It asks before checking out a fork's pull request.

## Install

`pnpm app:update` builds it into the build checkout's `apps/extension/dist`. In `chrome://extensions`, or `brave://extensions` in Brave, turn on Developer mode, choose **Load unpacked** and pick that folder. After the next update, reload it there.

The first link the browser opens asks whether github.com may open Gouda. Tick **Always allow** to skip it after that.
