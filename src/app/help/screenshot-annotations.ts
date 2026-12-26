export {
  annotationColors,
  layoutHelpCallouts,
  validateHelpCallouts,
  type AnnotationLayout,
} from "~/lib/help/screenshot-annotations";

export const annotationLabels = {
  en: {
    original: "Open original full screenshot",
    back: "Back to this guide step",
    pan: "This view keeps the original screenshot dimensions. Scroll horizontally or vertically to inspect every control.",
    open: "Open full screenshot",
  },
  zh: {
    original: "打开原始完整截图",
    back: "返回本指南步骤",
    pan: "此视图保留原始截图尺寸，可横向或纵向滚动查看每个控件。",
    open: "打开完整截图",
  },
} as const;
