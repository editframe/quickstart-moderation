# Moderation decisions for uploaded video

Decide whether each upload is shown to everyone, restricted to adults or held for a moderator, with policy tags, a rationale and timed evidence.

[Walkthrough](GUIDE.md) · [Interactive guide](https://editframe.com/docs/guides/pipelines/moderation)

## Quick start

Use Node.js 24 and npm. You need an Editframe organization with [Pipelines and LLM steps enabled](https://editframe.com/factory#contact). Hosted processing can incur charges.

```bash
git clone https://github.com/editframe/quickstart-moderation.git
cd quickstart-moderation
```

Set `EDITFRAME_TOKEN` in your terminal to the organization’s API key from the [Developers dashboard](https://editframe.com/resource/developers). Keep it out of browser code and Git.

Run the [sample footage](examples/moderation/sources.json) through [pipeline.json](examples/moderation/pipeline.json). The source list includes credits and usage terms.

```bash
node examples/scripts/run-example.mjs moderation --items pexels-video-7039914 --review wait
```

When a run pauses, [review the proposed results](https://editframe.com/docs/api/pipeline-runs#reviews) in the dashboard. The command waits for your decision.

Open `summary.json` in the printed directory. Each recording has its own `outputs/` folder and any downloaded renders in `media/`.

This command runs one clip. Omit `--items pexels-video-7039914` to score the full set with [the benchmark](examples/moderation/benchmark.mjs).

## Adapt with a coding agent

> Read GUIDE.md and the [Editframe pipeline skill](https://github.com/editframe/skills/tree/main/editframe-pipelines). Adapt this example to my inputs. Show me how to verify the result. Ask before uploading media or starting a paid run.
