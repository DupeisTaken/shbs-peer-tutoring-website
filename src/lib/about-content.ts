import { isLocale, LOCALES, type Locale } from "~/i18n/config";
import type { Block } from "~/lib/page-blocks";

/**
 * Reserved HomeContent key toggling whether /about renders an editor-authored custom page
 * (stored in CustomPage with slug "about") instead of the dedicated built-in About page.
 * Intentionally omitted from HOME_FIELDS so only adminProcedure (`home.setAboutMode`) can change it.
 */
export const ABOUT_CUSTOM_MODE_KEY = "about.useCustom";

/** Reserved slug for the optional editor-authored alternative About page. */
export const ABOUT_PAGE_SLUG = "about";

export type AboutRoleId = "tutees" | "tutors" | "crew" | "management" | "viewers";

export type AboutContent = {
  lang: Locale;
  navTitle: string;
  headerTitle: string;
  title: string;
  eyebrow: string;
  introduction: string;
  contentsLabel: string;
  stats: {
    heading: string;
    sessionsLabel: string;
    sessionsCaption: string;
    minutesLabel: string;
    minutesCaption: string;
  };
  story: {
    id: string;
    title: string;
    paragraphs: string[];
    pillars: { title: string; body: string }[];
  };
  howItWorks: {
    id: string;
    title: string;
    curriculumTitle: string;
    curriculumBody: string;
    formatTitle: string;
    facts: { label: string; value: string; detail: string }[];
    admissionTitle: string;
    admissionIntro: string;
    admissionSteps: { step: string; title: string; body: string }[];
  };
  team: {
    id: string;
    title: string;
    independenceLead: string;
    roles: {
      id: AboutRoleId;
      title: string;
      badge: string;
      body: string;
    }[];
    headContactLabel: string;
    headContactFallback: string;
    viewerCta: string;
  };
  audiences: {
    id: string;
    title: string;
    intro: string;
    cards: { title: string; audience: string; body: string }[];
  };
  getInvolved: {
    id: string;
    title: string;
    body: string;
    requestTutor: string;
    becomeTutor: string;
    joinCrew: string;
    followProgram: string;
    helpCenter: string;
    privacyPolicy: string;
  };
  customPreviewNote: string;
};

const en: AboutContent = {
  lang: "en",
  navTitle: "About the Program",
  headerTitle: "Program Information",
  title: "About SHBS Peer Tutoring",
  eyebrow: "100% Student-Run · Founded 2024",
  // Spell out the full school name once here; use SHBS everywhere else.
  introduction:
    "Founded in 2024 at Shanghai Hongrun Boyuan School (SHBS), SHBS Peer Tutoring is a completely student-run mutual-help organization. Tutors and tutees meet as equals—supporting one another across coursework while building genuine connections across campus.",
  contentsLabel: "Contents",
  stats: {
    heading: "Program Activity to Date",
    sessionsLabel: "Total sessions held",
    sessionsCaption: "Completed peer-tutoring sessions recorded to date.",
    minutesLabel: "Total minutes tutored",
    minutesCaption: "Recorded minutes of peer tutoring across campus.",
  },
  story: {
    id: "story",
    title: "Mission & Philosophy",
    paragraphs: [
      "SHBS Peer Tutoring began in 2024 with a straightforward idea: students who have just navigated a demanding course are often the clearest, most approachable guides for classmates working through it next.",
      "Rather than replicating a formal classroom hierarchy, the program is built on mutual help. Tutors and tutees collaborate as fellow students—sharing study strategies, working through difficult concepts together, and turning regular sessions into lasting friendships across grades.",
    ],
    pillars: [
      {
        title: "100% Student-Run",
        body: "Students lead every part of the organization—from recruitment and matching to scheduling, policies, and daily operations—independent of school faculty intervention.",
      },
      {
        title: "Equals in Learning",
        body: "Tutors and tutees sit on the same side of the table. Asking a question is welcomed, and teaching a concept deepens understanding for both students.",
      },
      {
        title: "Built for Connection",
        body: "Consistent after-school sessions create cross-grade mentorship and peer relationships that extend well beyond a single assignment or exam.",
      },
    ],
  },
  howItWorks: {
    id: "how-it-works",
    title: "How the Program Works",
    curriculumTitle: "Honors & AP Coverage",
    curriculumBody:
      "We support SHBS's Honors and Advanced Placement (AP) curriculum, offering peer tutoring for almost every course taught at the school. As course offerings or student interests grow, new subjects can be added to the program.",
    formatTitle: "Session Format",
    facts: [
      {
        label: "Group size",
        value: "1 tutor · 1–4 tutees",
        detail: "Focused one-on-one or small-group sessions tailored to the subject.",
      },
      {
        label: "Session length",
        value: "45 minutes",
        detail: "Standard sessions span 45 minutes with clear attendance tracking.",
      },
      {
        label: "Time & place",
        value: "After school · Classrooms",
        detail: "Pairs usually meet in campus classrooms right after the school day.",
      },
      {
        label: "Flexibility",
        value: "Agreed rescheduling",
        detail:
          "When regular timetables do not line up, tutors and tutees can agree on a rescheduled time.",
      },
    ],
    admissionTitle: "Becoming a Tutor",
    admissionIntro:
      "Every tutor enters the program through a transparent, student-led selection process focused on subject mastery, communication, and reliability.",
    admissionSteps: [
      {
        step: "01",
        title: "Application",
        body: "Students apply during tutor recruitment, choosing the subjects they want to support and sharing their academic background.",
      },
      {
        step: "02",
        title: "Interview & Training",
        body: "Applicants complete a student-run panel interview and training session covering teaching approach, expectations, and program policies.",
      },
      {
        step: "03",
        title: "Admission",
        body: "Accepted applicants join the active tutor roster, receive subject qualifications, and begin matching with tutees while earning service hours.",
      },
    ],
  },
  team: {
    id: "team",
    title: "Roles & Team",
    independenceLead:
      "SHBS Peer Tutoring is 100% student-run and operates independently of school faculty intervention. Every role below has a clear scope so students can collaborate reliably and transparently.",
    roles: [
      {
        id: "tutees",
        title: "Tutees",
        badge: "Learners",
        body: "Students who request free peer support in their chosen Honors or AP subjects, bring questions and materials, and work alongside a matched tutor.",
      },
      {
        id: "tutors",
        title: "Tutors",
        badge: "Peer mentors",
        body: "Fellow students admitted through application, panel interview, and training who lead sessions, share study methods, log attendance, and earn service hours.",
      },
      {
        id: "crew",
        title: "Crew",
        badge: "Campus support",
        body: "Student teammates who patrol tutoring classrooms during after-school sessions to confirm room activity and help keep attendance records trustworthy.",
      },
      {
        id: "management",
        title: "Management Team",
        badge: "Head · Admins · Coordinators",
        body: "Student leaders—combining the Program Head, Administrators, and Coordinators—who oversee recruitment, subject catalogs, matching, scheduling, reviews, and program continuity.",
      },
      {
        id: "viewers",
        title: "Viewers",
        badge: "Read-only spectators",
        body: "Spectators such as college admissions officers, parents, teachers, and external observers who may follow read-only program summaries. Viewers do not and will not have a say in program operations.",
      },
    ],
    headContactLabel: "Current Program Head contact",
    headContactFallback:
      "Reach the student Management Team through your usual SHBS contact channel or signed-in Messages.",
    viewerCta: "Follow the Program as a Viewer",
  },
  audiences: {
    id: "community",
    title: "Who It’s For",
    intro:
      "Whether you are already on campus, considering joining SHBS, or reviewing our student community from outside, here is what the program reflects.",
    cards: [
      {
        audience: "SHBS Students",
        title: "Learn, Teach, or Support",
        body: "Asking for help is normal here. Join as a tutee to stay ahead in a demanding course, apply as a tutor to sharpen what you know, or join Crew to support sessions across campus.",
      },
      {
        audience: "Prospective Students",
        title: "Campus Culture at SHBS",
        body: "Peer Tutoring shows how SHBS students actually treat one another: collaborative, self-motivated, and willing to invest after-school time to help classmates succeed.",
      },
      {
        audience: "College Admissions",
        title: "Independent Student Governance",
        body: "From custom scheduling and attendance software to peer interviews, policy governance, and Crew verification, the entire operation is built and run by students without faculty intervention.",
      },
    ],
  },
  getInvolved: {
    id: "get-involved",
    title: "Get Involved",
    body: "Ready to request a tutor, apply to teach, help run campus patrols, or learn how the portal works?",
    requestTutor: "Request a Tutor",
    becomeTutor: "Become a Tutor",
    joinCrew: "Join the Crew",
    followProgram: "Follow the Program",
    helpCenter: "Help Center",
    privacyPolicy: "Privacy Policy",
  },
  customPreviewNote:
    "You are previewing the editor-authored alternative About page. Visitors currently see the built-in About page until you switch the alternative on and publish it.",
};

const zh: AboutContent = {
  lang: "zh",
  navTitle: "关于项目",
  headerTitle: "项目信息",
  title: "关于宏润博源同伴辅导",
  eyebrow: "100% 学生自主运营 · 始于 2024",
  // Spell out the full school name once here; use 宏润博源 everywhere else in Chinese.
  introduction:
    "宏润博源同伴辅导创立于 2024 年，是上海青浦区宏润博源高级中学完全由学生自主运营的校园互助组织。在这里，辅导伙伴与学习伙伴平等交流，在攻克学业难题的同时建立真诚而长久的校园联结。",
  contentsLabel: "目录",
  stats: {
    heading: "项目累计数据",
    sessionsLabel: "累计辅导场次",
    sessionsCaption: "截至目前已记录并完成的同伴辅导场次。",
    minutesLabel: "累计辅导分钟数",
    minutesCaption: "截至目前已记录的校园同伴辅导总时长（分钟）。",
  },
  story: {
    id: "story",
    title: "理念与起源",
    paragraphs: [
      "宏润博源同伴辅导始于 2024 年一个朴素的想法：刚刚走过一门挑战性课程的同学，往往最了解学习中的卡点，也最容易与学弟学妹产生共鸣。",
      "我们不追求传统课堂式的上下级关系，而是强调同学之间的平等互助。辅导伙伴与学习伙伴并肩探讨问题、分享学习方法，也在每周的相处中建立跨越年级的信任与友谊。",
    ],
    pillars: [
      {
        title: "100% 学生自主运营",
        body: "从招募面试、科目配对到日程协调、制度制定与日常运营，全部由学生独立负责，不受学校教职人员干预。",
      },
      {
        title: "平等的同伴关系",
        body: "辅导伙伴与学习伙伴站在同一边。鼓励随时提问，分享思路也让双方对知识有更深的理解。",
      },
      {
        title: "建立有价值的联结",
        body: "持续的课后同伴辅导不仅帮助解决具体科目问题，更在校园里搭建起跨年级交流与彼此支持的社区。",
      },
    ],
  },
  howItWorks: {
    id: "how-it-works",
    title: "课程与运作",
    curriculumTitle: "覆盖荣誉与 AP 课程体系",
    curriculumBody:
      "项目面向宏润博源的荣誉课程与 AP 大学先修课程体系，涵盖校内几乎所有开设科目；随着课程变化与同学需求增长，也可以随时加入新的辅导科目。",
    formatTitle: "日常辅导形式",
    facts: [
      {
        label: "辅导规模",
        value: "1 位辅导伙伴 · 1–4 位学习伙伴",
        detail: "以一对一或小型小组形式开展，保证充分互动与针对性。",
      },
      {
        label: "标准时长",
        value: "45 分钟",
        detail: "常规辅导每场 45 分钟，并由系统清晰记录出勤与时长。",
      },
      {
        label: "时间与地点",
        value: "放学后 · 校内教室",
        detail: "通常在放学后的校内教室面对面进行。",
      },
      {
        label: "灵活改期",
        value: "协商调整时间",
        detail: "当常规课表冲突时，辅导伙伴与学习伙伴可以协商改期。",
      },
    ],
    admissionTitle: "成为辅导伙伴",
    admissionIntro:
      "每位辅导伙伴都需通过透明、由学生主导的选拔流程，确保学科基础、沟通能力与责任心。",
    admissionSteps: [
      {
        step: "01",
        title: "提交申请",
        body: "在辅导伙伴招募期内提交申请，选择希望辅导的科目并说明相关学习经历。",
      },
      {
        step: "02",
        title: "面试与培训",
        body: "参加由学生团队主持的小组面试与培训，了解辅导方法、沟通礼仪与项目规范。",
      },
      {
        step: "03",
        title: "正式加入",
        body: "通过评估后正式成为辅导伙伴，获得对应科目辅导资格，开始与学习伙伴配对并积累服务时数。",
      },
    ],
  },
  team: {
    id: "team",
    title: "团队与角色",
    independenceLead:
      "宏润博源同伴辅导 100% 由学生自主管理，独立于学校教职人员干预之外。不同角色分工明确，共同保障项目稳健、透明运转。",
    roles: [
      {
        id: "tutees",
        title: "学习伙伴",
        badge: "学习者",
        body: "选择自己需要支持的荣誉或 AP 科目，免费获得同学的耐心辅导，在交流中提升学习信心。",
      },
      {
        id: "tutors",
        title: "辅导伙伴",
        badge: "同伴助学",
        body: "通过报名、小组面试与培训加入的同学，负责准备并开展辅导、记录出勤，并获得对应服务时数。",
      },
      {
        id: "crew",
        title: "巡查队",
        badge: "校园支持",
        body: "在放学后辅导时段巡查教室的同伴成员，核实到场情况，帮助维护辅导秩序与出勤记录的公信力。",
      },
      {
        id: "management",
        title: "管理团队",
        badge: "负责人 · 管理员 · 协调员",
        body: "由项目负责人、管理员和协调员共同组成的学生管理团队，负责招募、科目管理、配对排课、审核与项目传承。",
      },
      {
        id: "viewers",
        title: "观察员",
        badge: "只读观察者",
        body: "面向大学招生官、家长、教师及校外关注者的观察身份，可查看只读项目概览。观察员不参与项目日常运营，也不拥有决策权。",
      },
    ],
    headContactLabel: "现任项目负责人联系邮箱",
    headContactFallback:
      "如需联系学生管理团队，请通过日常学校联系渠道沟通，或登录账号后使用站内私信。",
    viewerCta: "以观察员身份关注项目",
  },
  audiences: {
    id: "community",
    title: "面向群体",
    intro:
      "无论你是正在校园就读的同学、考虑转入宏润博源的学生，还是希望进一步了解我们学生社区的大学招生官，这里都是观察宏润博源的真实窗口。",
    cards: [
      {
        audience: "宏润博源在校同学",
        title: "学习、辅导或参与巡查",
        body: "在这里寻求帮助很自然。你可以成为学习伙伴攻克难点科目，申请成为辅导伙伴分享经验，或加入巡查队一起支持校园互助。",
      },
      {
        audience: "关注宏润博源的校外与转学同学",
        title: "真实的校园学习氛围",
        body: "同伴辅导展现了宏润博源真实的校园文化：同学彼此支持、主动担当，愿意在放学后花时间一起把课程学扎实。",
      },
      {
        audience: "大学招生官与外部观察者",
        title: "独立的学生组织治理",
        body: "从排课出勤系统到同伴面试、制度治理与巡查核验，整个组织完全由学生搭建和运行，不受校方教职干预。",
      },
    ],
  },
  getInvolved: {
    id: "get-involved",
    title: "加入项目",
    body: "准备好申请同伴辅导、加入辅导伙伴或巡查队，或进一步了解平台使用方式了吗？",
    requestTutor: "申请同伴辅导",
    becomeTutor: "成为辅导伙伴",
    joinCrew: "加入巡查队",
    followProgram: "关注项目",
    helpCenter: "帮助中心",
    privacyPolicy: "隐私政策",
  },
  customPreviewNote:
    "你正在预览通过内置编辑器创建的自定义关于页面。启用并发布该页面前，访客看到的仍是内置关于页面。",
};

const es: AboutContent = {
  lang: "es",
  navTitle: "Acerca del programa",
  headerTitle: "Información del programa",
  title: "Acerca de SHBS Peer Tutoring",
  eyebrow: "100 % dirigido por estudiantes · Fundado en 2024",
  // Spell out the full school name once here; use SHBS everywhere else.
  introduction:
    "Fundado en 2024 en Shanghai Hongrun Boyuan School (SHBS), SHBS Peer Tutoring es una organización de ayuda mutua completamente dirigida por estudiantes. Tutores y estudiantes se reúnen de igual a igual: se apoyan en sus asignaturas mientras construyen lazos genuinos en todo el campus.",
  contentsLabel: "Contenido",
  stats: {
    heading: "Actividad del programa hasta la fecha",
    sessionsLabel: "Total de sesiones realizadas",
    sessionsCaption: "Sesiones completadas de tutoría entre pares registradas hasta la fecha.",
    minutesLabel: "Total de minutos de tutoría",
    minutesCaption: "Minutos registrados de tutoría entre pares en todo el campus.",
  },
  story: {
    id: "story",
    title: "Misión y filosofía",
    paragraphs: [
      "SHBS Peer Tutoring comenzó en 2024 con una idea sencilla: quienes acaban de superar un curso exigente suelen ser los guías más claros y cercanos para los compañeros que lo cursan a continuación.",
      "En lugar de reproducir una jerarquía formal de aula, el programa se basa en la ayuda mutua. Tutores y estudiantes colaboran como compañeros: comparten estrategias de estudio, trabajan juntos los conceptos difíciles y convierten las sesiones regulares en amistades duraderas entre grados.",
    ],
    pillars: [
      {
        title: "100 % dirigido por estudiantes",
        body: "Los estudiantes lideran cada parte de la organización —desde la selección y la asignación hasta los horarios, las políticas y la operación diaria—, de forma independiente y sin intervención del profesorado.",
      },
      {
        title: "Iguales en el aprendizaje",
        body: "Tutores y estudiantes se sientan del mismo lado de la mesa. Aquí preguntar siempre está bien visto, y explicar un concepto profundiza la comprensión de ambos.",
      },
      {
        title: "Hecho para conectar",
        body: "Las sesiones constantes después de clases crean mentoría entre grados y relaciones entre compañeros que van mucho más allá de una sola tarea o examen.",
      },
    ],
  },
  howItWorks: {
    id: "how-it-works",
    title: "Cómo funciona el programa",
    curriculumTitle: "Cobertura Honors y AP",
    curriculumBody:
      "Apoyamos el plan de estudios Honors y Advanced Placement (AP) de SHBS, ofreciendo tutoría entre pares para casi todas las materias impartidas en el colegio. Conforme crecen la oferta de cursos y los intereses estudiantiles, se pueden añadir nuevas materias al programa.",
    formatTitle: "Formato de las sesiones",
    facts: [
      {
        label: "Tamaño del grupo",
        value: "1 tutor · 1–4 estudiantes",
        detail: "Sesiones enfocadas individuales o en grupos pequeños adaptadas a la materia.",
      },
      {
        label: "Duración de la sesión",
        value: "45 minutos",
        detail: "Las sesiones estándar duran 45 minutos con un registro claro de asistencia.",
      },
      {
        label: "Hora y lugar",
        value: "Después de clases · Aulas",
        detail: "Los grupos suelen reunirse en aulas del campus justo al terminar la jornada escolar.",
      },
      {
        label: "Flexibilidad",
        value: "Reprogramación acordada",
        detail:
          "Cuando los horarios habituales no coinciden, tutores y estudiantes pueden acordar otro horario.",
      },
    ],
    admissionTitle: "Cómo convertirse en tutor",
    admissionIntro:
      "Cada tutor ingresa al programa mediante un proceso de selección transparente y liderado por estudiantes, centrado en el dominio de la materia, la comunicación y la responsabilidad.",
    admissionSteps: [
      {
        step: "01",
        title: "Solicitud",
        body: "Los estudiantes se postulan durante la convocatoria de tutores, eligiendo las materias en las que desean apoyar y compartiendo su trayectoria académica.",
      },
      {
        step: "02",
        title: "Entrevista y capacitación",
        body: "Los postulantes completan una entrevista ante un panel estudiantil y una sesión de capacitación sobre enfoque pedagógico, expectativas y políticas del programa.",
      },
      {
        step: "03",
        title: "Admisión",
        body: "Quienes son aceptados se unen a la lista de tutores activos, obtienen la habilitación en sus materias y comienzan a emparejarse con estudiantes mientras obtienen horas de servicio.",
      },
    ],
  },
  team: {
    id: "team",
    title: "Roles y equipo",
    independenceLead:
      "SHBS Peer Tutoring es 100 % dirigido por estudiantes y opera con independencia de la intervención del profesorado. Cada rol a continuación tiene un alcance claro para que los estudiantes colaboren con fiabilidad y transparencia.",
    roles: [
      {
        id: "tutees",
        title: "Estudiantes",
        badge: "Aprendices",
        body: "Estudiantes que solicitan apoyo gratuito entre pares en sus materias Honors o AP elegidas, traen dudas y materiales, y trabajan junto a un tutor asignado.",
      },
      {
        id: "tutors",
        title: "Tutores",
        badge: "Compañeros guías",
        body: "Compañeros admitidos mediante solicitud, entrevista en panel y capacitación que dirigen las sesiones, comparten métodos de estudio, registran la asistencia y obtienen horas de servicio.",
      },
      {
        id: "crew",
        title: "Rondas",
        badge: "Apoyo en campus",
        body: "Compañeros que recorren las aulas de tutoría durante las sesiones después de clases para confirmar la actividad en sala y mantener confiables los registros de asistencia.",
      },
      {
        id: "management",
        title: "Equipo de gestión",
        badge: "Responsable · Administradores · Coordinadores",
        body: "Líderes estudiantiles —integrados por el Responsable del programa, Administradores y Coordinadores— que supervisan las convocatorias, el catálogo de materias, las asignaciones, los horarios, las revisiones y la continuidad del programa.",
      },
      {
        id: "viewers",
        title: "Observadores",
        badge: "Acceso de solo lectura",
        body: "Visitantes como responsables de admisiones universitarias, padres, docentes y observadores externos que pueden consultar resúmenes del programa en modo de solo lectura. Los observadores no intervienen ni intervendrán en la operación del programa.",
      },
    ],
    headContactLabel: "Contacto del Responsable actual del programa",
    headContactFallback:
      "Comunícate con el Equipo de gestión estudiantil por tu canal habitual de SHBS o mediante Mensajes tras iniciar sesión.",
    viewerCta: "Seguir el programa como observador",
  },
  audiences: {
    id: "community",
    title: "A quién está dirigido",
    intro:
      "Ya sea que estudies en el campus, estés considerando unirte a SHBS o conozcas nuestra comunidad estudiantil desde fuera, esto es lo que refleja el programa.",
    cards: [
      {
        audience: "Estudiantes de SHBS",
        title: "Aprende, enseña o apoya",
        body: "Aquí pedir ayuda es lo más normal. Únete como estudiante para llevar al día un curso exigente, postúlate como tutor para afianzar lo que sabes o únete a la ronda para apoyar las sesiones en el campus.",
      },
      {
        audience: "Futuros estudiantes",
        title: "La cultura escolar en SHBS",
        body: "La tutoría entre pares muestra cómo se tratan realmente los estudiantes de SHBS: colaborativos, motivados y dispuestos a dedicar tiempo después de clases para ayudar a sus compañeros a triunfar.",
      },
      {
        audience: "Admisiones universitarias",
        title: "Gobernanza estudiantil independiente",
        body: "Desde el software propio de horarios y asistencia hasta las entrevistas entre pares, la gestión de políticas y la verificación de rondas, todo el programa es creado y gestionado por estudiantes sin intervención del profesorado.",
      },
    ],
  },
  getInvolved: {
    id: "get-involved",
    title: "Participa",
    body: "¿Listo para solicitar un tutor, postularte como tutor, ayudar con las rondas en el campus o conocer cómo funciona el portal?",
    requestTutor: "Solicitar un tutor",
    becomeTutor: "Hazte tutor",
    joinCrew: "Unirse a la ronda",
    followProgram: "Seguir el programa",
    helpCenter: "Centro de ayuda",
    privacyPolicy: "Política de privacidad",
  },
  customPreviewNote:
    "Estás previsualizando la página Acerca de alternativa creada en el editor. Los visitantes seguirán viendo la página integrada hasta que actives y publiques la alternativa.",
};

const ja: AboutContent = {
  lang: "ja",
  navTitle: "プログラムについて",
  headerTitle: "プログラム情報",
  title: "SHBS Peer Tutoring について",
  eyebrow: "100% 生徒主体で運営 · 2024年設立",
  // Spell out the full school name once here; use SHBS everywhere else.
  introduction:
    "2024年に Shanghai Hongrun Boyuan School (SHBS) で設立された SHBS Peer Tutoring は、完全に生徒主体で運営される相互支援団体です。チューターと生徒が対等な立場で向き合い、教科の学びを支え合いながらキャンパス全体で温かなつながりを育んでいます。",
  contentsLabel: "目次",
  stats: {
    heading: "これまでの活動実績",
    sessionsLabel: "累計セッション数",
    sessionsCaption: "これまでに記録・完了したピアチュータリングのセッション数です。",
    minutesLabel: "累計指導時間（分）",
    minutesCaption: "キャンパス全体で記録されたピアチュータリングの合計時間（分）です。",
  },
  story: {
    id: "story",
    title: "理念と成り立ち",
    paragraphs: [
      "SHBS Peer Tutoring は2024年、あるシンプルな思いから始まりました。難しい科目を乗り越えたばかりの生徒こそ、次にその科目へ取り組む仲間にとって最も分かりやすく身近な案内役になれるということです。",
      "形式的な上下関係をつくるのではなく、私たちは生徒同士の助け合いを大切にしています。チューターと生徒が同じ目線で学習法を共有し、難しい概念に一緒に取り組むことで、学年を超えた信頼と友情を育んでいます。",
    ],
    pillars: [
      {
        title: "100% 生徒主体で運営",
        body: "募集やマッチングから日程調整、規定づくり、日々の運営まで、教職員の介入なしにすべて生徒が独立して担っています。",
      },
      {
        title: "対等な学び合い",
        body: "チューターと生徒は対等な立場で向き合います。気軽に質問できる雰囲気があり、教えることも双方の理解を深めます。",
      },
      {
        title: "つながりを育む場",
        body: "継続的な放課後のセッションを通じて、一つの課題や試験を超えた学年横断のメンター関係と仲間づくりが生まれます。",
      },
    ],
  },
  howItWorks: {
    id: "how-it-works",
    title: "プログラムの仕組み",
    curriculumTitle: "Honors・AP カリキュラム対応",
    curriculumBody:
      "SHBS の Honors および Advanced Placement（AP）カリキュラムに対応し、校内で開講されているほぼすべての科目でピアチュータリングを提供しています。開講科目や生徒の要望の変化に合わせて、新しい科目を追加することもできます。",
    formatTitle: "セッション形式",
    facts: [
      {
        label: "グループ人数",
        value: "チューター1名 · 生徒1〜4名",
        detail: "科目に合わせて集中できる個別または少人数形式で実施します。",
      },
      {
        label: "セッション時間",
        value: "45分",
        detail: "標準セッションは45分間で、出席状況も明確に記録されます。",
      },
      {
        label: "時間と場所",
        value: "放課後 · 校内教室",
        detail: "通常は放課後すぐの校内教室で対面にて行います。",
      },
      {
        label: "柔軟な調整",
        value: "合意による日程変更",
        detail:
          "通常の時間割が合わない場合は、チューターと生徒で相談して日程を調整できます。",
      },
    ],
    admissionTitle: "チューターになるには",
    admissionIntro:
      "すべてのチューターは、教科の理解度・コミュニケーション力・責任感を重視した、生徒主導の透明な選考プロセスを経て参加します。",
    admissionSteps: [
      {
        step: "01",
        title: "応募",
        body: "チューター募集期間中に応募し、指導を希望する科目とこれまでの学習履歴を提出します。",
      },
      {
        step: "02",
        title: "面接と研修",
        body: "生徒面接官による面接を受け、指導の進め方や期待される姿勢、プログラム規定についての研修を修了します。",
      },
      {
        step: "03",
        title: "認定・参加",
        body: "合格後は現役チューター名簿に登録され、対象科目の指導資格を取得して生徒とのマッチングを開始し、奉仕時間を積み重ねます。",
      },
    ],
  },
  team: {
    id: "team",
    title: "役割とチーム体制",
    independenceLead:
      "SHBS Peer Tutoring は100%生徒によって運営され、学校の教職員による介入から独立して活動しています。以下の各役割の範囲を明確にすることで、信頼性と透明性の高い協力体制を保っています。",
    roles: [
      {
        id: "tutees",
        title: "生徒",
        badge: "学習者",
        body: "希望する Honors または AP 科目で無料のピアサポートを申し込み、質問や教材を持ち寄って担当チューターと一緒に学ぶ生徒です。",
      },
      {
        id: "tutors",
        title: "チューター",
        badge: "ピアメンター",
        body: "応募・グループ面接・研修を経て認定された仲間で、セッションを進行し、学習法を共有しながら出席を記録して奉仕時間を得ます。",
      },
      {
        id: "crew",
        title: "巡回班",
        badge: "校内サポート",
        body: "放課後のセッション中に教室を巡回して実施状況を確認し、出席記録の信頼性を支える生徒メンバーです。",
      },
      {
        id: "management",
        title: "運営チーム",
        badge: "代表 · 管理者 · コーディネーター",
        body: "プログラム代表・管理者・コーディネーターから成る生徒リーダー陣で、募集、科目一覧、マッチング、日程調整、審査、プログラムの継承を統括します。",
      },
      {
        id: "viewers",
        title: "閲覧者",
        badge: "閲覧専用オブザーバー",
        body: "大学入試担当者、保護者、教員、学外の関係者など、読み取り専用のプログラム概要を閲覧できる立場です。閲覧者はプログラムの運営に関与せず、決定権も持ちません。",
      },
    ],
    headContactLabel: "現プログラム代表の連絡先",
    headContactFallback:
      "通常の SHBS 連絡手段、またはログイン後のメッセージ機能から生徒運営チームへご連絡ください。",
    viewerCta: "閲覧者としてプログラムをフォロー",
  },
  audiences: {
    id: "community",
    title: "対象となる方々",
    intro:
      "すでに校内で学んでいる生徒も、SHBS への入学を検討している方も、外部から生徒コミュニティをご覧になる方も、このプログラムには私たちのコミュニティの姿が表れています。",
    cards: [
      {
        audience: "SHBS 在校生",
        title: "学ぶ・教える・支える",
        body: "ここでは遠慮なく助けを求めることができます。生徒として難しい科目を乗り越えることも、チューターに応募して理解を深めることも、巡回班として校内の活動を支えることもできます。",
      },
      {
        audience: "入学を検討中の方",
        title: "SHBS のキャンパス文化",
        body: "ピアチュータリングは SHBS の生徒同士のありのままの関わり方を映し出しています。協力的で主体性があり、放課後の時間を使って仲間の成功を支え合う文化があります。",
      },
      {
        audience: "大学入試担当者の方へ",
        title: "独立した生徒自治運営",
        body: "独自の日程・出席管理システムから生徒同士の面接、規定運営、巡回確認に至るまで、教職員の介入なしにすべて生徒が構築し運営しています。",
      },
    ],
  },
  getInvolved: {
    id: "get-involved",
    title: "参加する",
    body: "チューターの申請、チューターや巡回班への応募、またはポータルの使い方を確認してみませんか？",
    requestTutor: "チューターを申請",
    becomeTutor: "チューターになる",
    joinCrew: "巡回班に参加",
    followProgram: "プログラムをフォロー",
    helpCenter: "ヘルプセンター",
    privacyPolicy: "プライバシーポリシー",
  },
  customPreviewNote:
    "エディターで作成したカスタム紹介ページをプレビューしています。カスタム版を有効化して公開するまで、訪問者には標準の紹介ページが表示されます。",
};

const ko: AboutContent = {
  lang: "ko",
  navTitle: "프로그램 소개",
  headerTitle: "프로그램 정보",
  title: "SHBS Peer Tutoring 소개",
  eyebrow: "100% 학생 자치 운영 · 2024년 설립",
  // Spell out the full school name once here; use SHBS everywhere else.
  introduction:
    "2024년 Shanghai Hongrun Boyuan School (SHBS)에서 설립된 SHBS Peer Tutoring은 100% 학생들이 직접 운영하는 상호 학습 지원 단체입니다. 튜터와 학생이 동등한 동료로 만나 교과 학습을 함께 돕고 캠퍼스 전반에 진정성 있는 유대를 쌓아갑니다.",
  contentsLabel: "목차",
  stats: {
    heading: "지금까지의 프로그램 활동",
    sessionsLabel: "누적 세션 수",
    sessionsCaption: "지금까지 기록 및 완료된 또래 튜터링 세션 수입니다.",
    minutesLabel: "누적 튜터링 시간(분)",
    minutesCaption: "캠퍼스 전역에서 기록된 또래 튜터링 총 시간(분)입니다.",
  },
  story: {
    id: "story",
    title: "미션과 철학",
    paragraphs: [
      "SHBS Peer Tutoring은 2024년 소박한 아이디어에서 시작되었습니다. 어려운 과목을 막 통과한 학생이야말로 그 과목을 배우는 동료에게 가장 명확하고 친근한 길잡이가 될 수 있다는 믿음입니다.",
      "딱딱한 교실의 상하 관계를 복제하는 대신, 본 프로그램은 상호 도움을 바탕으로 합니다. 튜터와 학생은 동료로서 공부법을 나누고 어려운 개념을 함께 풀어가며, 정기적인 만남을 통해 학년을 넘어선 깊은 우정을 쌓습니다.",
    ],
    pillars: [
      {
        title: "100% 학생 자치 운영",
        body: "모집과 매칭부터 일정 조율, 규정 수립, 일상 운영까지 모든 영역을 교직원의 개입 없이 학생들이 독립적으로 이끕니다.",
      },
      {
        title: "동등한 배움의 파트너",
        body: "튜터와 학생은 동등한 눈높이에서 함께 배웁니다. 누구나 편하게 질문할 수 있으며, 개념을 설명하는 과정은 두 학생 모두의 이해를 깊게 합니다.",
      },
      {
        title: "연결을 위한 공동체",
        body: "꾸준한 방과 후 세션은 단순한 과제나 시험 준비를 넘어 학년 간 멘토링과 지속적인 동료 관계를 만들어 줍니다.",
      },
    ],
  },
  howItWorks: {
    id: "how-it-works",
    title: "프로그램 운영 방식",
    curriculumTitle: "Honors 및 AP 교과 과정 지원",
    curriculumBody:
      "SHBS의 Honors 및 Advanced Placement(AP) 교육과정을 지원하며, 학교에서 개설되는 거의 모든 과목의 또래 튜터링을 제공합니다. 개설 과목이나 학생들의 수요가 늘어나면 새로운 과목을 프로그램에 추가할 수 있습니다.",
    formatTitle: "세션 진행 형식",
    facts: [
      {
        label: "그룹 규모",
        value: "튜터 1명 · 학생 1–4명",
        detail: "과목 특성에 맞춘 집중 1:1 또는 소그룹 세션으로 진행됩니다.",
      },
      {
        label: "세션 시간",
        value: "45분",
        detail: "표준 세션은 45분간 진행되며 출석이 명확하게 기록됩니다.",
      },
      {
        label: "시간 및 장소",
        value: "방과 후 · 교내 교실",
        detail: "보통 방과 직후 캠퍼스 내 교실에서 대면으로 진행됩니다.",
      },
      {
        label: "유연한 일정",
        value: "합의된 일정 변경",
        detail:
          "정규 시간표가 맞지 않을 경우 튜터와 학생이 협의하여 시간을 조정할 수 있습니다.",
      },
    ],
    admissionTitle: "튜터가 되는 과정",
    admissionIntro:
      "모든 튜터는 교과 이해도, 소통 능력, 책임감을 중심으로 한 투명한 학생 주도 선발 절차를 거쳐 합류합니다.",
    admissionSteps: [
      {
        step: "01",
        title: "지원서 제출",
        body: "튜터 모집 기간에 지원하여 지도하고 싶은 과목을 선택하고 학업 배경을 공유합니다.",
      },
      {
        step: "02",
        title: "면접 및 교육",
        body: "학생 면접관들이 진행하는 면접과 함께 지도 방식, 기대 역할, 프로그램 규정을 다루는 교육을 이수합니다.",
      },
      {
        step: "03",
        title: "합격 및 활동 시작",
        body: "합격자는 활동 튜터 명단에 합류해 과목별 지도 자격을 부여받고, 학생과 매칭되어 봉사 시간을 쌓기 시작합니다.",
      },
    ],
  },
  team: {
    id: "team",
    title: "역할 및 팀 구성",
    independenceLead:
      "SHBS Peer Tutoring은 100% 학생이 운영하며 학교 교직원의 개입 없이 독립적으로 활동합니다. 아래 각 역할의 범위가 명확히 정의되어 있어 학생들이 신뢰하고 투명하게 협업할 수 있습니다.",
    roles: [
      {
        id: "tutees",
        title: "학생",
        badge: "학습자",
        body: "원하는 Honors 또는 AP 과목에서 무료 또래 학습 지원을 신청하고, 질문과 학습 자료를 준비해 매칭된 튜터와 함께 공부하는 학생입니다.",
      },
      {
        id: "tutors",
        title: "튜터",
        badge: "또래 멘토",
        body: "지원서, 면접, 교육을 거쳐 선발된 동료 학생으로, 세션을 이끌고 학습법을 공유하며 출석을 기록하고 봉사 시간을 인정받습니다.",
      },
      {
        id: "crew",
        title: "순찰조",
        badge: "캠퍼스 지원",
        body: "방과 후 튜터링 세션 동안 교실을 순찰하며 수업 진행 여부를 확인하고 출석 기록의 신뢰성을 지키는 학생 팀원입니다.",
      },
      {
        id: "management",
        title: "운영팀",
        badge: "대표 · 관리자 · 코디네이터",
        body: "프로그램 대표, 관리자, 코디네이터로 구성된 학생 리더십으로, 모집, 과목 목록, 매칭, 일정 관리, 검토 및 프로그램의 지속적인 운영을 총괄합니다.",
      },
      {
        id: "viewers",
        title: "뷰어",
        badge: "읽기 전용 참관자",
        body: "대학 입학사정관, 학부모, 교사 및 외부 참관자 등 읽기 전용으로 프로그램 요약 정보를 확인할 수 있는 역할입니다. 뷰어는 프로그램 운영에 의사결정권을 갖지 않으며 앞으로도 개입하지 않습니다.",
      },
    ],
    headContactLabel: "현재 프로그램 대표 연락처",
    headContactFallback:
      "평소 사용하는 SHBS 연락 채널이나 로그인 후 메시지 기능을 통해 학생 운영팀에 연락하세요.",
    viewerCta: "뷰어로 프로그램 팔로우하기",
  },
  audiences: {
    id: "community",
    title: "대상 안내",
    intro:
      "이미 SHBS에 재학 중이든, 입학을 고려하고 있든, 외부에서 우리 학생 공동체를 살펴보고 있든, 본 프로그램이 보여주는 가치는 다음과 같습니다.",
    cards: [
      {
        audience: "SHBS 재학생",
        title: "배우고, 가르치고, 지원하기",
        body: "이곳에서는 편하게 도움을 요청할 수 있습니다. 학생으로 참여해 어려운 과목을 따라잡고, 튜터로 지원해 지식을 다지거나, 순찰조로 합류해 캠퍼스 세션을 지원해 보세요.",
      },
      {
        audience: "입학 희망 학생",
        title: "SHBS의 캠퍼스 문화",
        body: "또래 튜터링은 SHBS 학생들이 서로를 대하는 진짜 모습을 보여줍니다. 협력적이고 자기주도적이며, 방과 후 시간을 기꺼이 나누어 동료의 성장을 돕습니다.",
      },
      {
        audience: "대학 입학처",
        title: "독립적인 학생 자치 운영",
        body: "자체 일정·출석 관리 소프트웨어부터 또래 면접, 정책 운영, 순찰조 확인까지 전체 운영 체계가 교직원 개입 없이 학생들에 의해 구축되고 운영됩니다.",
      },
    ],
  },
  getInvolved: {
    id: "get-involved",
    title: "참여하기",
    body: "튜터를 신청하거나, 튜터 및 순찰조에 지원하거나, 포털 사용 방법을 알아볼 준비가 되셨나요?",
    requestTutor: "튜터 신청",
    becomeTutor: "튜터 지원",
    joinCrew: "순찰조 지원",
    followProgram: "프로그램 팔로우",
    helpCenter: "도움말 센터",
    privacyPolicy: "개인정보 처리방침",
  },
  customPreviewNote:
    "편집기에서 작성한 사용자 지정 소개 페이지를 미리 보고 있습니다. 사용자 지정 버전을 활성화하고 게시하기 전까지는 방문자에게 기본 소개 페이지가 표시됩니다.",
};

const el: AboutContent = {
  lang: "el",
  navTitle: "Σχετικά με το πρόγραμμα",
  headerTitle: "Πληροφορίες προγράμματος",
  title: "Σχετικά με το SHBS Peer Tutoring",
  eyebrow: "100% διοίκηση από μαθητές · Ιδρύθηκε το 2024",
  // Spell out the full school name once here; use SHBS everywhere else.
  introduction:
    "Το SHBS Peer Tutoring ιδρύθηκε το 2024 στο Shanghai Hongrun Boyuan School (SHBS) και αποτελεί έναν οργανισμό αλληλοβοήθειας που λειτουργεί εξ ολοκλήρου από μαθητές. Βοηθοί και μαθητές συναντιούνται ως ίσοι, υποστηρίζοντας ο ένας τον άλλον στα μαθήματα και χτίζοντας ουσιαστικούς δεσμούς σε όλο το σχολείο.",
  contentsLabel: "Περιεχόμενα",
  stats: {
    heading: "Δραστηριότητα προγράμματος έως σήμερα",
    sessionsLabel: "Συνολικές συνεδρίες",
    sessionsCaption: "Ολοκληρωμένες συνεδρίες ομότιμης υποστήριξης που έχουν καταγραφεί έως σήμερα.",
    minutesLabel: "Συνολικά λεπτά υποστήριξης",
    minutesCaption: "Καταγεγραμμένα λεπτά ομότιμης υποστήριξης σε όλο το σχολείο.",
  },
  story: {
    id: "story",
    title: "Αποστολή και φιλοσοφία",
    paragraphs: [
      "Το SHBS Peer Tutoring ξεκίνησε το 2024 με μια απλή ιδέα: οι μαθητές που μόλις ολοκλήρωσαν ένα απαιτητικό μάθημα είναι συχνά οι πιο σαφείς και προσιτοί καθοδηγητές για τους συμμαθητές τους που το παρακολουθούν στη συνέχεια.",
      "Αντί να αναπαράγει μια τυπική σχολική ιεραρχία, το πρόγραμμα βασίζεται στην αλληλοβοήθεια. Βοηθοί και μαθητές συνεργάζονται ως συμμαθητές—μοιράζονται στρατηγικές μελέτης, επεξεργάζονται μαζί δύσκολες έννοιες και μετατρέπουν τις τακτικές συνεδρίες σε διαχρονικές φιλίες μεταξύ τάξεων.",
    ],
    pillars: [
      {
        title: "100% διοίκηση από μαθητές",
        body: "Οι μαθητές ηγούνται κάθε πτυχής του οργανισμού—από την επιλογή και την αντιστοίχιση έως τον προγραμματισμό, τις πολιτικές και την καθημερινή λειτουργία—ανεξάρτητα από παρεμβάσεις του διδακτικού προσωπικού.",
      },
      {
        title: "Ίσοι στη μάθηση",
        body: "Βοηθοί και μαθητές βρίσκονται στην ίδια πλευρά της μάθησης. Κάθε ερώτηση είναι ευπρόσδεκτη και η εξήγηση μιας έννοιας βαθαίνει την κατανόηση και των δύο.",
      },
      {
        title: "Χτισμένο για ουσιαστικούς δεσμούς",
        body: "Οι σταθερές απογευματινές συνεδρίες δημιουργούν καθοδήγηση μεταξύ τάξεων και σχέσεις συνεργασίας που ξεπερνούν μια μεμονωμένη εργασία ή εξέταση.",
      },
    ],
  },
  howItWorks: {
    id: "how-it-works",
    title: "Πώς λειτουργεί το πρόγραμμα",
    curriculumTitle: "Κάλυψη μαθημάτων Honors & AP",
    curriculumBody:
      "Υποστηρίζουμε το πρόγραμμα σπουδών Honors και Advanced Placement (AP) του SHBS, προσφέροντας ομότιμη υποστήριξη για σχεδόν κάθε μάθημα που διδάσκεται στο σχολείο. Καθώς αυξάνονται τα μαθήματα ή τα ενδιαφέροντα των μαθητών, μπορούν να προστεθούν νέα μαθήματα στο πρόγραμμα.",
    formatTitle: "Μορφή συνεδριών",
    facts: [
      {
        label: "Μέγεθος ομάδας",
        value: "1 βοηθός · 1–4 μαθητές",
        detail: "Στοχευμένες ατομικές ή μικρών ομάδων συνεδρίες προσαρμοσμένες στο μάθημα.",
      },
      {
        label: "Διάρκεια συνεδρίας",
        value: "45 λεπτά",
        detail: "Οι τυπικές συνεδρίες διαρκούν 45 λεπτά με σαφή καταγραφή παρουσιών.",
      },
      {
        label: "Ώρα και χώρος",
        value: "Μετά το σχολείο · Αίθουσες",
        detail: "Οι ομάδες συνήθως συναντιούνται σε αίθουσες του σχολείου αμέσως μετά τη λήξη των μαθημάτων.",
      },
      {
        label: "Ευελιξία",
        value: "Συμφωνημένη αλλαγή ώρας",
        detail:
          "Όταν τα τακτικά προγράμματα δεν ταιριάζουν, βοηθοί και μαθητές μπορούν να συμφωνήσουν μια νέα ώρα.",
      },
    ],
    admissionTitle: "Πώς να γίνετε βοηθός",
    admissionIntro:
      "Κάθε βοηθός εντάσσεται στο πρόγραμμα μέσα από μια διαφανή, μαθητοκεντρική διαδικασία επιλογής με έμφαση στη γνώση του αντικειμένου, την επικοινωνία και την αξιοπιστία.",
    admissionSteps: [
      {
        step: "01",
        title: "Αίτηση",
        body: "Οι μαθητές υποβάλλουν αίτηση κατά την περίοδο εγγραφών βοηθών, επιλέγοντας τα μαθήματα που επιθυμούν να υποστηρίξουν και περιγράφοντας το ακαδημαϊκό τους υπόβαθρο.",
      },
      {
        step: "02",
        title: "Συνέντευξη και εκπαίδευση",
        body: "Οι υποψήφιοι ολοκληρώνουν συνέντευξη ενώπιον επιτροπής μαθητών και εκπαιδευτική συνεδρία σχετικά με τη διδακτική προσέγγιση, τις προσδοκίες και τις πολιτικές του προγράμματος.",
      },
      {
        step: "03",
        title: "Ένταξη",
        body: "Όσοι γίνουν δεκτοί εντάσσονται στο ενεργό μητρώο βοηθών, λαμβάνουν πιστοποίηση μαθημάτων και ξεκινούν τις αντιστοιχίσεις με μαθητές κερδίζοντας ώρες προσφοράς.",
      },
    ],
  },
  team: {
    id: "team",
    title: "Ρόλοι και ομάδα",
    independenceLead:
      "Το SHBS Peer Tutoring διοικείται κατά 100% από μαθητές και λειτουργεί ανεξάρτητα από παρεμβάσεις του διδακτικού προσωπικού. Κάθε ρόλος παρακάτω έχει σαφές πεδίο ευθύνης, ώστε οι μαθητές να συνεργάζονται με αξιοπιστία και διαφάνεια.",
    roles: [
      {
        id: "tutees",
        title: "Μαθητές",
        badge: "Συμμετέχοντες",
        body: "Μαθητές που ζητούν δωρεάν ομότιμη υποστήριξη στα επιλεγμένα μαθήματα Honors ή AP, φέρνουν ερωτήσεις και υλικό και συνεργάζονται με έναν αντιστοιχισμένο βοηθό.",
      },
      {
        id: "tutors",
        title: "Βοηθοί",
        badge: "Ομότιμοι μέντορες",
        body: "Συμμαθητές που γίνονται δεκτοί μέσω αίτησης, συνέντευξης επιτροπής και εκπαίδευσης, οι οποίοι συντονίζουν συνεδρίες, μοιράζονται μεθόδους μελέτης, καταγράφουν παρουσίες και κερδίζουν ώρες προσφοράς.",
      },
      {
        id: "crew",
        title: "Περίπολος",
        badge: "Υποστήριξη σχολείου",
        body: "Μαθητές-μέλη που περιπολούν στις αίθουσες κατά τις απογευματινές συνεδρίες για να επιβεβαιώνουν τη λειτουργία των αιθουσών και τη φερεγγυότητα των αρχείων παρουσίας.",
      },
      {
        id: "management",
        title: "Ομάδα Διαχείρισης",
        badge: "Υπεύθυνος · Διαχειριστές · Συντονιστές",
        body: "Μαθητές-ηγέτες—ο Υπεύθυνος του προγράμματος, οι Διαχειριστές και οι Συντονιστές—που επιβλέπουν την επιλογή, τον κατάλογο μαθημάτων, τις αντιστοιχίσεις, τον προγραμματισμό, τις αξιολογήσεις και τη συνέχεια του προγράμματος.",
      },
      {
        id: "viewers",
        title: "Παρατηρητές",
        badge: "Θεατές μόνο για ανάγνωση",
        body: "Επισκέπτες όπως υπεύθυνοι εισαγωγών πανεπιστημίων, γονείς, εκπαιδευτικοί και εξωτερικοί παρατηρητές που μπορούν να παρακολουθούν περιλήψεις του προγράμματος μόνο για ανάγνωση. Οι παρατηρητές δεν έχουν και δεν θα έχουν λόγο στη λειτουργία του προγράμματος.",
      },
    ],
    headContactLabel: "Επικοινωνία με τον τρέχοντα Υπεύθυνο προγράμματος",
    headContactFallback:
      "Επικοινωνήστε με τη μαθητική Ομάδα Διαχείρισης μέσω του συνηθισμένου σας καναλιού στο SHBS ή μέσω Μηνυμάτων αφού συνδεθείτε.",
    viewerCta: "Παρακολούθηση του προγράμματος ως Παρατηρητής",
  },
  audiences: {
    id: "community",
    title: "Σε ποιους απευθύνεται",
    intro:
      "Είτε φοιτάτε ήδη στο σχολείο, είτε σκέφτεστε να ενταχθείτε στο SHBS, είτε γνωρίζετε τη μαθητική μας κοινότητα απ’ έξω, δείτε τι αντικατοπτρίζει το πρόγραμμα.",
    cards: [
      {
        audience: "Μαθητές του SHBS",
        title: "Μάθετε, διδάξτε ή υποστηρίξτε",
        body: "Εδώ το να ζητάτε βοήθεια είναι απολύτως φυσικό. Συμμετέχετε ως μαθητής για να ανταποκρίνεστε με σιγουριά σε ένα απαιτητικό μάθημα, υποβάλετε αίτηση ως βοηθός για να εμβαθύνετε στις γνώσεις σας ή ενταχθείτε στην περίπολο για να στηρίξετε τις συνεδρίες.",
      },
      {
        audience: "Υποψήφιοι μαθητές",
        title: "Η σχολική κουλτούρα στο SHBS",
        body: "Το Peer Tutoring δείχνει πώς συμπεριφέρονται πραγματικά οι μαθητές του SHBS μεταξύ τους: συνεργατικά, με πρωτοβουλία και με διάθεση να αφιερώσουν απογευματινό χρόνο για να βοηθήσουν τους συμμαθητές τους να πετύχουν.",
      },
      {
        audience: "Εισαγωγές πανεπιστημίων",
        title: "Ανεξάρτητη μαθητική διοίκηση",
        body: "Από το ειδικά σχεδιασμένο λογισμικό προγραμματισμού και παρουσιών έως τις συνεντεύξεις από ομοτίμους, τη διαχείριση πολιτικών και την επαλήθευση περιπόλου, ολόκληρη η λειτουργία έχει δημιουργηθεί και διευθύνεται από μαθητές χωρίς παρέμβαση διδασκόντων.",
      },
    ],
  },
  getInvolved: {
    id: "get-involved",
    title: "Συμμετέχετε",
    body: "Έτοιμοι να ζητήσετε βοηθό, να υποβάλετε αίτηση για να διδάξετε, να βοηθήσετε στις περιπόλους ή να μάθετε πώς λειτουργεί η πλατφόρμα;",
    requestTutor: "Αίτημα βοηθού",
    becomeTutor: "Γίνετε βοηθός",
    joinCrew: "Συμμετοχή στην περίπολο",
    followProgram: "Παρακολούθηση Προγράμματος",
    helpCenter: "Κέντρο βοήθειας",
    privacyPolicy: "Πολιτική απορρήτου",
  },
  customPreviewNote:
    "Προβάλλετε σε προεπισκόπηση την εναλλακτική σελίδα «Σχετικά» που δημιουργήθηκε στον επεξεργαστή. Οι επισκέπτες εξακολουθούν να βλέπουν την ενσωματωμένη σελίδα έως ότου ενεργοποιήσετε και δημοσιεύσετε την εναλλακτική.",
};

const de: AboutContent = {
  lang: "de",
  navTitle: "Über das Programm",
  headerTitle: "Programminformationen",
  title: "Über SHBS Peer Tutoring",
  eyebrow: "100 % von Schülerinnen und Schülern geleitet · Gegründet 2024",
  // Spell out the full school name once here; use SHBS everywhere else.
  introduction:
    "Das 2024 an der Shanghai Hongrun Boyuan School (SHBS) gegründete SHBS Peer Tutoring ist eine vollständig von Schülerinnen und Schülern geleitete Initiative zur gegenseitigen Unterstützung. Tutoren und Lernende begegnen sich auf Augenhöhe – sie helfen einander im Unterrichtsstoff und knüpfen echte Verbindungen auf dem Campus.",
  contentsLabel: "Inhalt",
  stats: {
    heading: "Bisherige Programmaktivität",
    sessionsLabel: "Durchgeführte Sitzungen gesamt",
    sessionsCaption: "Bisher erfasste abgeschlossene Peer-Tutoring-Sitzungen.",
    minutesLabel: "Unterrichtete Minuten gesamt",
    minutesCaption: "Auf dem Campus erfasste Minuten im Peer Tutoring.",
  },
  story: {
    id: "story",
    title: "Mission & Philosophie",
    paragraphs: [
      "SHBS Peer Tutoring begann 2024 mit einer einfachen Idee: Schülerinnen und Schüler, die einen anspruchsvollen Kurs gerade erst gemeistert haben, sind oft die klarsten und zugänglichsten Ansprechpartner für Mitschülerinnen und Mitschüler, die ihn als Nächstes belegen.",
      "Anstatt formale Unterrichtshierarchien nachzubilden, beruht das Programm auf gegenseitiger Hilfe. Tutoren und Lernende arbeiten als Gleichaltrige zusammen – sie teilen Lernstrategien, erarbeiten schwierige Konzepte gemeinsam und lassen aus regelmäßigen Sitzungen jahrgangsübergreifende Freundschaften entstehen.",
    ],
    pillars: [
      {
        title: "100 % selbstverwaltet",
        body: "Schülerinnen und Schüler leiten jeden Bereich der Organisation – von Bewerbung und Zuteilung über Terminplanung und Richtlinien bis hin zum täglichen Betrieb – unabhängig von Eingriffen der Lehrkräfte.",
      },
      {
        title: "Lernen auf Augenhöhe",
        body: "Tutoren und Lernende sitzen auf derselben Seite des Tisches. Fragen zu stellen ist ausdrücklich erwünscht, und das Erklären eines Konzepts vertieft das Verständnis auf beiden Seiten.",
      },
      {
        title: "Für echten Zusammenhalt",
        body: "Regelmäßige Nachmittagssitzungen fördern jahrgangsübergreifendes Mentoring und persönliche Beziehungen, die weit über eine einzelne Aufgabe oder Prüfung hinausreichen.",
      },
    ],
  },
  howItWorks: {
    id: "how-it-works",
    title: "So funktioniert das Programm",
    curriculumTitle: "Honors- & AP-Fächerangebot",
    curriculumBody:
      "Wir unterstützen den Honors- und Advanced-Placement-(AP-)Lehrplan der SHBS und bieten Peer Tutoring für nahezu jedes an der Schule unterrichtete Fach an. Wenn sich das Kursangebot oder die Interessen der Lernenden erweitern, können neue Fächer hinzugefügt werden.",
    formatTitle: "Sitzungsformat",
    facts: [
      {
        label: "Gruppengröße",
        value: "1 Tutor · 1–4 Lernende",
        detail: "Fokussierte Einzel- oder Kleingruppensitzungen, abgestimmt auf das Fach.",
      },
      {
        label: "Sitzungsdauer",
        value: "45 Minuten",
        detail: "Standardsitzungen dauern 45 Minuten mit transparenter Anwesenheitserfassung.",
      },
      {
        label: "Zeit & Ort",
        value: "Nach der Schule · Klassenräume",
        detail: "Die Gruppen treffen sich meist direkt nach Schulschluss in Klassenräumen auf dem Campus.",
      },
      {
        label: "Flexibilität",
        value: "Flexible Terminabsprache",
        detail:
          "Wenn reguläre Stundenpläne nicht zusammenpassen, können Tutoren und Lernende gemeinsam einen Ersatztermin vereinbaren.",
      },
    ],
    admissionTitle: "Tutor werden",
    admissionIntro:
      "Jeder Tutor wird über ein transparentes, von Schülerinnen und Schülern geführtes Auswahlverfahren aufgenommen, das Fachkompetenz, Kommunikationsfähigkeit und Zuverlässigkeit prüft.",
    admissionSteps: [
      {
        step: "01",
        title: "Bewerbung",
        body: "Interessierte bewerben sich während der Tutoren-Bewerbungsphase, wählen ihre Wunschfächer und geben ihren bisherigen schulischen Hintergrund an.",
      },
      {
        step: "02",
        title: "Gespräch & Schulung",
        body: "Bewerberinnen und Bewerber absolvieren ein von Schülerinnen und Schülern geleitetes Auswahlgespräch sowie eine Schulung zu Vermittlungsansätzen, Erwartungen und Programmrichtlinien.",
      },
      {
        step: "03",
        title: "Aufnahme",
        body: "Aufgenommene Tutoren treten dem aktiven Tutorenteam bei, erhalten ihre Fachqualifikationen, werden mit Lernenden zusammengebracht und sammeln Servicestunden.",
      },
    ],
  },
  team: {
    id: "team",
    title: "Rollen & Team",
    independenceLead:
      "SHBS Peer Tutoring wird zu 100 % von Schülerinnen und Schülern geführt und arbeitet unabhängig von Eingriffen des Lehrpersonals. Jede der folgenden Rollen hat einen klaren Aufgabenbereich für verlässliche und transparente Zusammenarbeit.",
    roles: [
      {
        id: "tutees",
        title: "Lernende",
        badge: "Teilnehmende",
        body: "Schülerinnen und Schüler, die kostenlose Unterstützung durch Gleichaltrige in gewählten Honors- oder AP-Fächern anfragen, Fragen und Materialien mitbringen und gemeinsam mit einem zugeteilten Tutor arbeiten.",
      },
      {
        id: "tutors",
        title: "Tutoren",
        badge: "Peer-Mentoren",
        body: "Mitschülerinnen und Mitschüler, die über Bewerbung, Auswahlgespräch und Schulung aufgenommen wurden, Sitzungen leiten, Lernmethoden teilen, Anwesenheiten erfassen und Servicestunden erhalten.",
      },
      {
        id: "crew",
        title: "Rundgang",
        badge: "Campus-Unterstützung",
        body: "Teammitglieder aus der Schülerschaft, die während der Nachmittagssitzungen durch die Räume gehen, um den Sitzungsbetrieb zu bestätigen und verlässliche Anwesenheitsnachweise zu sichern.",
      },
      {
        id: "management",
        title: "Leitungsteam",
        badge: "Leiter · Administratoren · Koordinatoren",
        body: "Schülerinnen und Schüler in Führungsrollen – Programmleiter, Administratoren und Koordinatoren –, die Bewerbungen, Fächerkataloge, Zuteilungen, Zeitpläne, Prüfungen und die Kontinuität des Programms verantworten.",
      },
      {
        id: "viewers",
        title: "Betrachter",
        badge: "Beobachtende (nur Lesezugriff)",
        body: "Beobachtende wie Hochschulzulassungsstellen, Eltern, Lehrkräfte und externe Gäste, die schreibgeschützte Programmübersichten verfolgen können. Betrachter haben keinen Einfluss auf den Programmbetrieb und werden diesen auch nicht erhalten.",
      },
    ],
    headContactLabel: "Kontakt zum aktuellen Programmleiter",
    headContactFallback:
      "Wenden Sie sich über Ihren gewohnten SHBS-Kontaktweg oder nach dem Anmelden über Nachrichten an das Schüler-Leitungsteam.",
    viewerCta: "Programm als Betrachter verfolgen",
  },
  audiences: {
    id: "community",
    title: "Für wen das Programm gedacht ist",
    intro:
      "Ob Sie bereits an der Schule sind, einen Wechsel zur SHBS erwägen oder unsere Schulgemeinschaft von außen kennenlernen möchten – hier sehen Sie, wofür das Programm steht.",
    cards: [
      {
        audience: "SHBS-Schülerschaft",
        title: "Lernen, Lehren oder Unterstützen",
        body: "Um Hilfe zu bitten ist hier selbstverständlich. Machen Sie als Lernende mit, um in einem anspruchsvollen Kurs dranzubleiben, bewerben Sie sich als Tutor, um eigenes Wissen zu vertiefen, oder treten Sie dem Rundgang bei.",
      },
      {
        audience: "Interessierte Schülerinnen & Schüler",
        title: "Campuskultur an der SHBS",
        body: "Peer Tutoring zeigt, wie Schülerinnen und Schüler der SHBS tatsächlich miteinander umgehen: hilfsbereit, eigeninitiativ und bereit, nach der Schule Zeit für den Erfolg ihrer Mitschülerinnen und Mitschüler einzusetzen.",
      },
      {
        audience: "Hochschulzulassungen",
        title: "Unabhängige Schülerselbstverwaltung",
        body: "Von der eigens entwickelten Planungs- und Anwesenheitssoftware über Peer-Interviews und Richtlinienverwaltung bis zur Bestätigung durch den Rundgang wird der gesamte Betrieb ohne Eingriffe von Lehrkräften von Schülerinnen und Schülern aufgebaut und geführt.",
      },
    ],
  },
  getInvolved: {
    id: "get-involved",
    title: "Mitmachen",
    body: "Bereit, einen Tutor anzufragen, sich als Tutor oder für den Rundgang zu bewerben oder mehr über das Portal zu erfahren?",
    requestTutor: "Tutor anfragen",
    becomeTutor: "Tutor werden",
    joinCrew: "Rundgang beitreten",
    followProgram: "Programm verfolgen",
    helpCenter: "Hilfezentrum",
    privacyPolicy: "Datenschutzerklärung",
  },
  customPreviewNote:
    "Sie sehen eine Vorschau der im Editor erstellten alternativen Über-uns-Seite. Besucherinnen und Besucher sehen weiterhin die integrierte Seite, bis Sie die Alternative aktivieren und veröffentlichen.",
};

const fr: AboutContent = {
  lang: "fr",
  navTitle: "À propos du programme",
  headerTitle: "Informations sur le programme",
  title: "À propos de SHBS Peer Tutoring",
  eyebrow: "100 % géré par les élèves · Fondé en 2024",
  // Spell out the full school name once here; use SHBS everywhere else.
  introduction:
    "Fondé en 2024 à Shanghai Hongrun Boyuan School (SHBS), SHBS Peer Tutoring est une organisation d’entraide entièrement dirigée par les élèves. Tuteurs et élèves se rencontrent d’égal à égal : ils se soutiennent dans leurs cours tout en tissant des liens sincères sur le campus.",
  contentsLabel: "Sommaire",
  stats: {
    heading: "Activité du programme à ce jour",
    sessionsLabel: "Nombre total de séances",
    sessionsCaption: "Séances de tutorat entre pairs terminées et enregistrées à ce jour.",
    minutesLabel: "Nombre total de minutes de tutorat",
    minutesCaption: "Minutes enregistrées de tutorat entre pairs sur le campus.",
  },
  story: {
    id: "story",
    title: "Mission et philosophie",
    paragraphs: [
      "SHBS Peer Tutoring est né en 2024 d’une idée simple : les élèves qui viennent de réussir un cours exigeant sont souvent les guides les plus clairs et les plus accessibles pour les camarades qui l’abordent ensuite.",
      "Plutôt que de reproduire une hiérarchie scolaire formelle, le programme repose sur l’entraide. Tuteurs et élèves collaborent en tant que camarades : ils partagent des méthodes de travail, explorent ensemble les notions difficiles et transforment les séances régulières en amitiés durables entre niveaux.",
    ],
    pillars: [
      {
        title: "100 % géré par les élèves",
        body: "Les élèves dirigent chaque aspect de l’organisation — du recrutement et des appariements à la planification, aux politiques et aux opérations quotidiennes — en toute indépendance vis-à-vis du corps enseignant.",
      },
      {
        title: "Égaux dans l’apprentissage",
        body: "Tuteurs et élèves sont assis du même côté de la table. Poser une question est toujours encouragé, et expliquer un concept approfondit la compréhension de chacun.",
      },
      {
        title: "Conçu pour créer des liens",
        body: "Des séances régulières après les cours favorisent le mentorat entre niveaux et des relations entre pairs qui dépassent largement un simple devoir ou examen.",
      },
    ],
  },
  howItWorks: {
    id: "how-it-works",
    title: "Fonctionnement du programme",
    curriculumTitle: "Matières Honors et AP",
    curriculumBody:
      "Nous accompagnons le programme Honors et Advanced Placement (AP) de SHBS, en proposant du tutorat entre pairs pour presque toutes les matières enseignées à l’école. À mesure que l’offre de cours ou les besoins des élèves évoluent, de nouvelles matières peuvent être ajoutées.",
    formatTitle: "Format des séances",
    facts: [
      {
        label: "Taille du groupe",
        value: "1 tuteur · 1 à 4 élèves",
        detail: "Séances individuelles ou en petit groupe adaptées à la matière.",
      },
      {
        label: "Durée d’une séance",
        value: "45 minutes",
        detail: "Les séances standard durent 45 minutes avec un suivi clair des présences.",
      },
      {
        label: "Horaire et lieu",
        value: "Après les cours · Salles de classe",
        detail: "Les binômes et groupes se retrouvent généralement dans des salles du campus juste après les cours.",
      },
      {
        label: "Flexibilité",
        value: "Report convenu ensemble",
        detail:
          "Lorsque les emplois du temps habituels ne coïncident pas, tuteurs et élèves peuvent convenir d’un autre créneau.",
      },
    ],
    admissionTitle: "Devenir tuteur",
    admissionIntro:
      "Chaque tuteur intègre le programme à l’issue d’une sélection transparente menée par les élèves, axée sur la maîtrise des matières, la communication et la fiabilité.",
    admissionSteps: [
      {
        step: "01",
        title: "Candidature",
        body: "Les élèves postulent pendant le recrutement des tuteurs en choisissant les matières souhaitées et en présentant leur parcours académique.",
      },
      {
        step: "02",
        title: "Entretien et formation",
        body: "Les candidats passent un entretien devant un jury d’élèves et suivent une formation portant sur l’approche pédagogique, les attentes et les politiques du programme.",
      },
      {
        step: "03",
        title: "Admission",
        body: "Les candidats retenus rejoignent la liste des tuteurs actifs, reçoivent leurs qualifications par matière et commencent les séances avec des élèves tout en cumulant des heures de service.",
      },
    ],
  },
  team: {
    id: "team",
    title: "Rôles et équipe",
    independenceLead:
      "SHBS Peer Tutoring est 100 % dirigé par les élèves et fonctionne indépendamment de l’intervention du corps enseignant. Chaque rôle ci-dessous dispose d’un périmètre clair pour une collaboration fiable et transparente.",
    roles: [
      {
        id: "tutees",
        title: "Élèves",
        badge: "Apprenants",
        body: "Élèves qui demandent un soutien gratuit entre pairs dans les matières Honors ou AP de leur choix, apportent leurs questions et supports, et travaillent avec un tuteur attribué.",
      },
      {
        id: "tutors",
        title: "Tuteurs",
        badge: "Mentors pairs",
        body: "Camarades admis sur candidature, entretien en jury et formation, qui animent les séances, partagent des méthodes d’étude, enregistrent les présences et obtiennent des heures de service.",
      },
      {
        id: "crew",
        title: "Ronde",
        badge: "Soutien sur le campus",
        body: "Élèves volontaires qui effectuent des rondes dans les salles pendant les séances après les cours pour confirmer l’activité et garantir la fiabilité des registres de présence.",
      },
      {
        id: "management",
        title: "Équipe de gestion",
        badge: "Responsable · Administrateurs · Coordinateurs",
        body: "Responsables élèves — réunissant le Responsable du programme, les Administrateurs et les Coordinateurs — qui supervisent le recrutement, le catalogue des matières, les appariements, les horaires, les validations et la continuité du programme.",
      },
      {
        id: "viewers",
        title: "Observateurs",
        badge: "Visiteurs en lecture seule",
        body: "Observateurs tels que les responsables des admissions universitaires, parents, enseignants et visiteurs externes pouvant consulter des synthèses en lecture seule. Les observateurs n’interviennent pas et n’interviendront pas dans le fonctionnement du programme.",
      },
    ],
    headContactLabel: "Contact du Responsable actuel du programme",
    headContactFallback:
      "Contactez l’Équipe de gestion des élèves via votre canal SHBS habituel ou par Messages une fois connecté.",
    viewerCta: "Suivre le programme en tant qu’observateur",
  },
  audiences: {
    id: "community",
    title: "À qui s’adresse le programme",
    intro:
      "Que vous soyez déjà sur le campus, que vous envisagiez de rejoindre SHBS ou que vous découvriez notre communauté scolaire de l’extérieur, voici ce que reflète le programme.",
    cards: [
      {
        audience: "Élèves de SHBS",
        title: "Apprendre, enseigner ou soutenir",
        body: "Demander de l’aide est tout à fait naturel ici. Rejoignez le programme comme élève pour réussir un cours exigeant, postulez comme tuteur pour consolider vos acquis ou rejoignez la ronde pour soutenir les séances.",
      },
      {
        audience: "Futurs élèves",
        title: "La culture de campus à SHBS",
        body: "Le tutorat entre pairs illustre la façon dont les élèves de SHBS se comportent réellement entre eux : solidaires, autonomes et prêts à consacrer du temps après les cours à la réussite de leurs camarades.",
      },
      {
        audience: "Admissions universitaires",
        title: "Gouvernance autonome par les élèves",
        body: "Du logiciel sur mesure de planification et de présence aux entretiens entre pairs, en passant par la gouvernance des politiques et la vérification des rondes, tout est conçu et géré par les élèves sans intervention du corps enseignant.",
      },
    ],
  },
  getInvolved: {
    id: "get-involved",
    title: "S’impliquer",
    body: "Prêt à demander un tuteur, postuler pour enseigner, participer aux rondes sur le campus ou découvrir le fonctionnement du portail ?",
    requestTutor: "Demander un tuteur",
    becomeTutor: "Devenir tuteur",
    joinCrew: "Rejoindre la ronde",
    followProgram: "Suivre le programme",
    helpCenter: "Centre d’aide",
    privacyPolicy: "Politique de confidentialité",
  },
  customPreviewNote:
    "Vous prévisualisez la page À propos personnalisée créée dans l’éditeur. Les visiteurs voient toujours la page intégrée tant que cette version alternative n’est pas activée et publiée.",
};

const ABOUT_CONTENT: Record<Locale, AboutContent> = {
  en,
  zh,
  es,
  ja,
  ko,
  el,
  de,
  fr,
};

/** Resolve localized About page copy across all bundled locales, falling back to English for custom locales. */
export function getAboutContent(locale: string): AboutContent {
  return isLocale(locale) ? ABOUT_CONTENT[locale] : en;
}

/** Starter localized titles used when an editor first enables a custom alternative About page. */
export function buildStarterAboutTitle(): Record<Locale, string> {
  return Object.fromEntries(
    LOCALES.map((loc) => [loc, ABOUT_CONTENT[loc].title]),
  ) as Record<Locale, string>;
}

/** Starter multilingual blocks used when an editor first enables a custom alternative About page. */
export function buildStarterAboutBlocks(): Block[] {
  return [
    {
      id: "about-intro",
      type: "RICH_TEXT",
      align: "center",
      text: {
        en: "## About SHBS Peer Tutoring\n\nFounded in 2024 at Shanghai Hongrun Boyuan School (SHBS), SHBS Peer Tutoring is a 100% student-run mutual-help organization operating independently of school faculty intervention. Tutors and tutees meet as equals across our Honors and Advanced Placement (AP) curriculum—building understanding and genuine campus connections.",
        zh: "## 关于宏润博源同伴辅导\n\n宏润博源同伴辅导创立于 2024 年，是上海青浦区宏润博源高级中学 100% 由学生自主运营、独立于教职人员干预之外的校园互助组织。辅导伙伴与学习伙伴在荣誉与 AP 课程体系中平等交流、共同成长。",
        es: "## Acerca de SHBS Peer Tutoring\n\nFundado en 2024 en Shanghai Hongrun Boyuan School (SHBS), SHBS Peer Tutoring es una organización de ayuda mutua 100 % dirigida por estudiantes que opera con independencia del profesorado. Tutores y estudiantes se reúnen de igual a igual en el plan de estudios Honors y AP, fortaleciendo la comprensión y los lazos en el campus.",
        ja: "## SHBS Peer Tutoring について\n\n2024年に Shanghai Hongrun Boyuan School (SHBS) で設立された SHBS Peer Tutoring は、教職員の介入から独立して100%生徒主体で運営される相互支援団体です。チューターと生徒が Honors および AP カリキュラムの中で対等に学び合い、理解とつながりを深めています。",
        ko: "## SHBS Peer Tutoring 소개\n\n2024년 Shanghai Hongrun Boyuan School (SHBS)에서 설립된 SHBS Peer Tutoring은 교직원 개입 없이 100% 학생이 운영하는 상호 지원 단체입니다. 튜터와 학생이 Honors 및 AP 교과 과정 전반에서 동등하게 만나 이해와 캠퍼스 유대를 함께 키워갑니다.",
        el: "## Σχετικά με το SHBS Peer Tutoring\n\nΤο SHBS Peer Tutoring ιδρύθηκε το 2024 στο Shanghai Hongrun Boyuan School (SHBS) και αποτελεί έναν οργανισμό αλληλοβοήθειας 100% διοικούμενο από μαθητές, ανεξάρτητο από παρεμβάσεις διδασκόντων. Βοηθοί και μαθητές συναντιούνται ως ίσοι στο πρόγραμμα Honors και AP, καλλιεργώντας κατανόηση και ουσιαστικούς δεσμούς.",
        de: "## Über SHBS Peer Tutoring\n\nDas 2024 an der Shanghai Hongrun Boyuan School (SHBS) gegründete SHBS Peer Tutoring ist eine zu 100 % von Schülerinnen und Schülern geleitete Initiative ohne Eingriffe der Lehrkräfte. Tutoren und Lernende begegnen sich im Honors- und AP-Lehrplan auf Augenhöhe und stärken Verständnis sowie Gemeinschaft auf dem Campus.",
        fr: "## À propos de SHBS Peer Tutoring\n\nFondé en 2024 à Shanghai Hongrun Boyuan School (SHBS), SHBS Peer Tutoring est une organisation d’entraide 100 % dirigée par les élèves, indépendante du corps enseignant. Tuteurs et élèves se rencontrent d’égal à égal autour des cours Honors et AP pour approfondir leur compréhension et tisser des liens sincères.",
      },
    },
    {
      id: "about-cols",
      type: "COLUMNS",
      card: true,
      columns: [
        [
          {
            id: "about-c1",
            type: "RICH_TEXT",
            text: {
              en: "**How sessions work**\n\nStandard 45-minute sessions pair 1 tutor with 1–4 tutees in classrooms after school, with flexible rescheduling when timetables do not line up.",
              zh: "**辅导形式**\n\n常规辅导每场 45 分钟，由 1 位辅导伙伴与 1–4 位学习伙伴在放学后的教室开展，课表冲突时可协商改期。",
              es: "**Cómo funcionan las sesiones**\n\nLas sesiones estándar de 45 minutos reúnen a 1 tutor con 1–4 estudiantes en aulas después de clases, con reprogramación flexible si los horarios no coinciden.",
              ja: "**セッションの進め方**\n\n標準45分のセッションでチューター1名と生徒1〜4名が放課後の教室に集まり、時間割が合わない場合は柔軟に日程変更できます。",
              ko: "**세션 진행 방식**\n\n표준 45분 세션은 방과 후 교실에서 튜터 1명과 학생 1–4명이 함께 진행하며, 시간표가 맞지 않을 경우 유연하게 일정을 조정할 수 있습니다.",
              el: "**Πώς λειτουργούν οι συνεδρίες**\n\nΟι τυπικές συνεδρίες των 45 λεπτών συνδέουν 1 βοηθό με 1–4 μαθητές σε αίθουσες μετά το σχολείο, με ευέλικτη αλλαγή ώρας όταν τα προγράμματα δεν ταιριάζουν.",
              de: "**Ablauf der Sitzungen**\n\nIn 45-minütigen Standardsitzungen arbeitet 1 Tutor nach der Schule in Klassenräumen mit 1–4 Lernenden, mit flexibler Terminverschiebung bei Stundenplankonflikten.",
              fr: "**Déroulement des séances**\n\nLes séances standard de 45 minutes réunissent 1 tuteur et 1 à 4 élèves en salle après les cours, avec possibilité de report lorsque les emplois du temps ne coïncident pas.",
            },
          },
        ],
        [
          {
            id: "about-c2",
            type: "RICH_TEXT",
            text: {
              en: "**The whole student team**\n\nTutees, interviewed and trained tutors, campus Crew, and the student Management Team run the program together, while Viewers may follow read-only summaries without operational say.",
              zh: "**完整的团队**\n\n学习伙伴、经面试与培训加入的辅导伙伴、巡查队与学生管理团队共同运转项目；观察员仅作只读观察，不参与项目运营决策。",
              es: "**Todo el equipo estudiantil**\n\nEstudiantes, tutores entrevistados y capacitados, la ronda en el campus y el Equipo de gestión estudiantil dirigen el programa juntos, mientras que los observadores siguen resúmenes de solo lectura sin voz operativa.",
              ja: "**生徒チーム全体で運営**\n\n生徒、面接・研修を経たチューター、巡回班、生徒運営チームが協力してプログラムを運営し、閲覧者は運営に介入せず読み取り専用の概要を確認できます。",
              ko: "**함께하는 학생 팀**\n\n학생, 면접과 교육을 거친 튜터, 교내 순찰조, 학생 운영팀이 함께 프로그램을 이끌며, 뷰어는 운영 개입 없이 읽기 전용 요약만 살펴볼 수 있습니다.",
              el: "**Όλη η μαθητική ομάδα**\n\nΜαθητές, βοηθοί που επιλέχθηκαν με συνέντευξη και εκπαίδευση, η περίπολος και η μαθητική Ομάδα Διαχείρισης λειτουργούν μαζί το πρόγραμμα, ενώ οι παρατηρητές βλέπουν περιλήψεις μόνο για ανάγνωση χωρίς λόγο στη λειτουργία.",
              de: "**Das gesamte Schülerteam**\n\nLernende, ausgewählte und geschulte Tutoren, der Rundgang auf dem Campus und das Schüler-Leitungsteam tragen das Programm gemeinsam, während Betrachter nur schreibgeschützte Übersichten ohne Mitspracherecht verfolgen.",
              fr: "**Toute l’équipe d’élèves**\n\nÉlèves, tuteurs sélectionnés et formés, ronde sur le campus et Équipe de gestion des élèves font vivre le programme ensemble, tandis que les observateurs consultent des synthèses en lecture seule sans rôle décisionnel.",
            },
          },
        ],
      ],
    },
    {
      id: "about-cta",
      type: "BUTTONS",
      align: "center",
      buttons: [
        {
          label: Object.fromEntries(
            LOCALES.map((loc) => [loc, ABOUT_CONTENT[loc].getInvolved.requestTutor]),
          ),
          href: "/tutee",
          style: "primary",
        },
        {
          label: Object.fromEntries(
            LOCALES.map((loc) => [loc, ABOUT_CONTENT[loc].getInvolved.becomeTutor]),
          ),
          href: "/tutor",
          style: "secondary",
        },
      ],
    },
  ];
}
