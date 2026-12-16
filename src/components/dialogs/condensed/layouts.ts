/**
 * Condensed layouts of the Full Configuration windows, following PyQt
 * SLEAP's training/inference dialog (sleap/gui/learning/main_tab.py for the
 * "Training/Inference Pipeline" tab, dialog.py + config/training_editor_form.yaml
 * for each "<Model> Model Configuration" tab): its box names, box order and
 * field order. Ids are the dialogs' CondensedSlot ids (mostly their search
 * field ids).
 *
 * Settings PyQt doesn't have (sleap-nn-only ones, and this app's own) are
 * left out on purpose: CondensedView collects them in an "Other" box at the
 * end, in the Full view's order. APP_ONLY_* below list them so a test can
 * check none of them is placed by mistake and nothing PyQt has is missing.
 */
import type { CondensedLayout } from "./CondensedConfig";

/** PyQt main_tab.py, training mode: one column of boxes. */
export const TRAINING_PIPELINE_LAYOUT: CondensedLayout = {
  columns: [
    [
      {
        title: "Pipeline Type",
        items: [{ id: "pipeline-type-info", wide: true }, "field-anchorpart", "field-sigma-centroid", "field-sigma-nodes"],
      },
      {
        title: "Inference Target",
        items: [{ id: "field-inferencetarget", wide: true }, "field-skipuserlabeled", { id: "field-existingpredictions", wide: true }],
      },
      {
        title: "Preprocessing / Postprocessing",
        items: ["field-ensurechannels", "field-maxinstances", { id: "field-filteroverlap", wide: true }, { id: "preproc-empty", wide: true }],
      },
      {
        title: "Performance",
        items: ["field-datapipeline", "field-dataloaderworkers", "field-accelerator", "field-numdevices"],
      },
      {
        title: "WandB",
        items: [
          { id: "wandb-status", wide: true },
          "field-wandb-enable",
          "field-wandb-uploadviz",
          "field-wandb-openbrowser",
          { id: "field-wandb-apikey", wide: true },
          "field-wandb-entity",
          "field-wandb-project",
          "field-wandb-runid",
          "field-wandb-group",
          { id: "wandb-empty", wide: true },
        ],
      },
      { title: "Evaluation", items: ["field-eval-enable", "field-eval-frequency"] },
      {
        title: "Output",
        items: [
          "field-runname",
          "field-runsfolder",
          { id: "field-checkpoint", wide: true },
          { id: "field-visualization", wide: true },
          { id: "output-empty", wide: true },
        ],
      },
      // Not in PyQt (it trains on this computer only), but a box of its own:
      // where the run happens is too important to sit in "Other".
      { title: "Remote Training", items: [{ id: "pipeline-remote", wide: true }] },
    ],
  ],
  otherWide: ["pipeline-bbox-fields", "wandb-offline-note"],
};

/** Pipeline-tab settings PyQt's dialog doesn't have: they land in "Other". */
export const APP_ONLY_PIPELINE = [
  "pipeline-bbox-fields", // box pipelines (sleap-nn 0.3.5+)
  "field-trainerstrategy",
  "field-deviceindices",
  "field-wandb-offline",
  "wandb-offline-note",
  "field-eval-oksstddev",
  "field-eval-oksscale",
  "field-eval-matchthreshold",
  "field-checkpoint-topk",
  "field-checkpoint-monitor",
  "field-checkpoint-mode",
  "field-export-format",
  "field-use-exported-inference",
] as const;

/**
 * PyQt dialog.py TrainingEditorWidget: the config picker on top, then
 * [receptive field] | Data, Augmentation, Optimization | Model.
 */
export const TRAINING_HEAD_LAYOUT: CondensedLayout = {
  header: ["head-config-file", "head-reuse", "head-training-mode"],
  columns: [
    [{ title: "Receptive Field", items: [{ id: "head-model-preview", wide: true }] }],
    [
      {
        title: "Data",
        items: [
          "field-validationfraction",
          "field-overfitmode",
          "field-randomseed",
          { id: "field-inputscaling", wide: true },
          { id: "field-cropsize", wide: true },
          { id: "field-usenegativeframes", wide: true },
          "field-negativelossweight",
          // A box detector's own data settings (empty validation frames, classes, ignore regions).
          { id: "head-detector-data", wide: true },
        ],
      },
      {
        title: "Augmentation",
        items: [
          { id: "field-rotation", wide: true },
          { id: "field-scaleaug", wide: true },
          { id: "field-uniformnoise", wide: true },
          { id: "field-gaussiannoise", wide: true },
          { id: "field-contrast", wide: true },
          { id: "field-brightness", wide: true },
          // A box detector's zoom-out and DETR augmentation.
          { id: "head-detector-augmentation", wide: true },
        ],
      },
      {
        title: "Optimization",
        items: [
          "field-batchsize",
          "field-maxepochs",
          "field-learningrate",
          "field-stoponplateau",
          "field-plateaumindelta",
          "field-earlystopping",
          "field-onlinemining",
          "field-minhardkeypoints",
          "field-maxhardkeypoints",
          // A box detector's Best model by.
          { id: "head-detector-optimization", wide: true },
        ],
      },
    ],
    [
      {
        title: "Model",
        items: [
          { id: "field-backbone", wide: true },
          "field-backbonesize",
          // A DETR detector's input size, queries, decoder and starting weights.
          { id: "head-detr-model", wide: true },
          { id: "field-pretrainedweights", wide: true },
          "field-stemstride",
          "field-maxstride",
          { id: "head-maxstride-note", wide: true },
          "field-filters",
          "field-filtersrate",
          "field-middleblock",
          "field-upinterpolate",
        ],
      },
      {
        title: "Heads",
        items: [
          "field-sigma",
          "field-outputstride",
          "field-confmapsweight",
          "field-pafssigma",
          "field-pafsoutputstride",
          "field-pafsweight",
          "field-classvectorsfclayers",
          "field-classvectorsfcunits",
          "field-classvectorsglobalpool",
          "field-classvectorsweight",
          "field-classmapssigma",
          "field-classmapsoutputstride",
          "field-classmapsweight",
        ],
      },
    ],
  ],
  // "Other" goes under Model and Heads, in that column.
  otherColumn: 2,
  // sleap-nn 0.4 settings with wide controls (lists, grids, notes).
  otherWide: [
    "field-vit-model",
    "vit-problems",
    "field-prompts-nodes",
    "field-prompts-edges",
    "field-prompts-corruption",
    "prompt-problems",
    "qat-problems",
    "embedding-problems",
    "field-cropextras-chiralityaxis",
    "field-cropextras-chiralitypairs",
    "crop-extras-problems",
  ],
};

/** Per-model settings PyQt's dialog doesn't have: they land in "Other". */
export const APP_ONLY_HEAD = [
  "field-flip",
  "field-trainstepsperepoch",
  "field-mintrainstepsperepoch",
  "field-optimizer",
  "field-lrschedulertype",
  "field-lrscheduler-stepsize",
  "field-lrscheduler-gamma",
  "field-lrscheduler-threshold",
  "field-lrscheduler-thresholdmode",
  "field-lrscheduler-cooldown",
  "field-lrscheduler-patience",
  "field-lrscheduler-factor",
  "field-lrscheduler-minlr",
  "field-lrscheduler-cosine-warmupepochs",
  "field-lrscheduler-cosine-warmupstartlr",
  "field-lrscheduler-cosine-etamin",
  "field-lrscheduler-linear-warmupepochs",
  "field-lrscheduler-linear-warmupstartlr",
  "field-lrscheduler-linear-endlr",
  "field-hardtoeasyratio",
  "field-lossscale",
  // Pretrained (HuggingFace Hub) and DINOv2 windowed backbones (sleap-nn 0.4)
  "field-vit-model",
  "field-vit-weights",
  "field-vit-freeze",
  "field-vit-tokenstride",
  "field-vit-decoder",
  "field-vit-neck",
  "field-vit-decoderchannels",
  "field-vit-detailstem",
  "field-vit-stemchannels",
  "field-vit-droppath",
  "field-vit-gradckpt",
  "field-vit-encoderlrscale",
  "field-vit-layerdecay",
  // Spatial prompts (sleap-nn 0.4.0a3)
  "field-prompts-enable",
  "field-prompts-mode",
  "field-prompts-nodes",
  "field-prompts-edges",
  "field-prompts-sigma",
  "field-prompts-vispower",
  "field-prompts-detectorkeypoints",
  "field-prompts-corruption",
  // NVFP4 quantization-aware training (sleap-nn 0.4.0a3)
  "field-qat-enable",
  "field-qat-targets",
  "field-qat-amaxdecay",
  "field-windowed-size",
  "field-windowed-numwindows",
  // Re-ID embedding model (sleap-nn 0.3.4)
  "field-embedding-dim",
  "field-embedding-fclayers",
  "field-embedding-fcunits",
  "field-embedding-pool",
  "field-embedding-normalize",
  "field-embedding-freeze",
  "field-embedding-anchor",
  "field-embedding-centroidmethod",
  "field-embedding-centroidfallback",
  "field-embedding-detectionmode",
  "field-embedding-burnin",
  "field-embedding-backgroundfill",
  "field-embedding-cropcentering",
  "field-embedding-positives",
  "field-embedding-negatives",
  "field-embedding-excludesametrack",
  "field-embedding-samevideo",
  "field-embedding-loss",
  "field-embedding-temperature",
  "field-embedding-margin",
  "field-embedding-sampler",
  "field-embedding-groups",
  "field-embedding-samplespergroup",
  "field-embedding-projection",
  "field-embedding-projectiondim",
  "field-embedding-proofread",
  "field-embedding-globalnames",
  "field-embedding-deduplicated",
  "field-embedding-selectmetric",
  // Experimental centered-instance heads + SimCC (sleap-nn 0.4.0a1–a3)
  "field-cropextras-probpose",
  "field-cropextras-probposeweight",
  "field-cropextras-probposeeoks",
  "field-cropextras-probposeeoksweight",
  "field-cropextras-cosine",
  "field-cropextras-cosinescale",
  "field-cropextras-imcorr",
  "field-cropextras-imcorrchannels",
  "field-cropextras-imcorrwindow",
  "field-cropextras-imcorrhidden",
  "field-cropextras-imcorrmaxoffset",
  "field-cropextras-imcorrweight",
  "field-cropextras-chirality",
  "field-cropextras-chiralityaxis",
  "field-cropextras-chiralitypairs",
  "field-cropextras-chiralityviewfactored",
  "field-cropextras-chiralityweight",
  "field-cropextras-chiralitysource",
  "field-cropextras-chiralityposweight",
  "field-cropextras-simcc",
] as const;

/**
 * PyQt main_tab.py, inference mode. Its Pipeline Type, Inference Target,
 * Batch Size and devices live in the Inference panel, not this window.
 */
export const INFERENCE_LAYOUT: CondensedLayout = {
  columns: [
    [
      {
        title: "Preprocessing / Postprocessing",
        items: ["field-maxinstances", "field-filteroverlapping", "field-filtermethod", "field-filterthreshold"],
      },
      {
        title: "Tracker",
        items: [
          "field-tracking",
          { id: "tracking-disabled-note", wide: true },
          "field-trackermethod",
          "field-maxtracks",
          "field-similarity",
          "field-matching",
          "field-trackwindow",
          "field-robust",
          "field-connectbreaks",
        ],
      },
      { title: "Performance", items: ["field-peakthreshold"] },
      // Desktop only, as in Training: where the run happens gets its own box.
      { title: "Remote Inference", items: [{ id: "inference-remote", wide: true }] },
    ],
  ],
};

/** Inference settings PyQt's dialog doesn't have: they land in "Other". */
export const APP_ONLY_INFERENCE = [
  "field-ensurechannels", // PyQt shows Convert Colors when training only
  "field-minmatchpoints",
  "field-minnewtrackpoints",
  "field-scoringreduction",
  "field-targetinstancecount",
  "field-precull",
  "field-precull-iou",
  "field-cleaninstancecount",
  "field-cleaniou",
  "field-flowscale",
  "field-flowwindow",
  "field-flowlevels",
  "kalman-note",
  "field-kftrackfeatures",
  "field-kfinitframecount",
  "field-kfresetgapsize",
  "field-kfnodeindices",
  "field-integralrefinement",
  "field-integralpatch",
  "field-precision",
  "field-uploadbatches",
  "field-fliptest",
  "field-rescore",
  "field-bboxnmsi",
  "field-bboxvisbeta",
  "field-probposethreshold",
  "field-chiralityview",
  "field-slpversion",
  "field-npoints",
  "field-maxedgeratio",
  "field-distpenalty",
  "field-minlinescores",
  "field-posenmsoksthreshold",
  "field-posenmsboxiou",
  "field-filterminvisiblenodes",
  "field-filterminvisiblenodefraction",
  "field-filterminmeannodescore",
  "field-filterminstancescore",
  "field-filtermincentroiddistance",
] as const;
