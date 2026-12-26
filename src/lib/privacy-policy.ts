import "server-only";

import { isLocale, type Locale } from "~/i18n/config";

/** Repository-owned public notice, separate from versioned participation agreements.
 * Keep all bundled translations in sync with data handling; unknown locales use English. */
export type PrivacyPolicy = {
  lang: Locale;
  title: string;
  introduction: string;
  updatedLabel: string;
  contentsLabel: string;
  contactTitle: string;
  contactBody: string;
  contactFallback: string;
  sections: { id: string; title: string; paragraphs: string[] }[];
};

export const PRIVACY_POLICY_UPDATED = "2026-10-30";

const en: PrivacyPolicy = {
  lang: "en",
  title: "Privacy Policy",
  introduction:
    "This policy explains how the peer-tutoring website handles information when you browse, create an account or take part in the program.",
  updatedLabel: "Last updated",
  contentsLabel: "Contents",
  contactTitle: "Questions about your information?",
  contactBody:
    "Contact program management to ask about your information, request access, correction or deletion, or raise a privacy concern. The team may need to verify your identity and review which records must be retained. Do not send passwords or verification codes.",
  contactFallback:
    "If you do not have an account, contact the school's peer-tutoring program team through your usual school contact. If you are signed in, you can also use private messages to contact management.",
  sections: [
    {
      id: "captcha",
      title: "Optional bot verification",
      paragraphs: [
        "When management enables CAPTCHA, public tutee and viewer signup/resend uses Aliyun CAPTCHA 2.0. Starting verification loads Aliyun scripts that collect device, browser, network and interaction signals for risk assessment in mainland China. Contact the program team if you cannot complete the challenge. Existing-account sign-in and emailed account confirmation do not require this check.",
        "The application stores keyed hashes for abuse counters, proof-replay prevention and short-lived, action-bound grants. It does not store raw CAPTCHA proofs. Expired security records are removed in bounded batches as requests arrive. Disabling CAPTCHA stops new application-initiated checks as open pages refresh; requests already sent to Aliyun cannot be recalled.",
      ],
    },
    {
      id: "information",
      title: "Information we collect",
      paragraphs: [
        "Account and contact information includes your first and last names, optional preferred name and name in another language, username, email addresses, password hash, verification status and account preferences. Depending on the form and your role, you may also provide your grade, phone number, preferred contact method or school affiliation.",
        "Program records include signup and application answers, subject choices and qualifications, availability, assignments, attendance, service hours, interview notes and votes, patrol observations, feedback, disciplinary records, appeals and membership requests. Policy acceptance records include the accepted text, version, signature and time. Signup information can be stored before you verify your email or finish creating an account.",
        "We store messages, recipients, read status, notifications and delivery records, as well as management decisions and audit history. Security processing uses verification and recovery records and request information, such as an IP address, to limit abuse. The hosting service may also keep technical request and error logs.",
      ],
    },
    {
      id: "purposes",
      title: "How information is used",
      paragraphs: [
        "Information supports account access and recovery, matching tutees with tutors, scheduling, attendance and service-hour records, recruitment, program communication, feedback, appeals and management review. Security and audit records help prevent misuse and investigate problems.",
        "You can manage available profile, email and notification settings in your account. Optional email notices depend on your preferences and program settings; account security notices are sent independently of optional notification preferences.",
        "Staff-reviewed historical-record invitations use the invited email, a separate verification code and a password to create a personal login when needed. Staff record identity-review evidence; the account name comes from the reviewed archive. Creating this login does not enroll you or accept a current participation agreement. Personal historical access is limited to records explicitly owned by your account.",
      ],
    },
    {
      id: "access",
      title: "Who can access information",
      paragraphs: [
        "Access depends on role, participation and assignment. Participants can access their own records and the information made available for their tutoring or crew duties. Authorized program staff can access records needed for management and review. Viewers and departure-based observers receive permitted read-only summaries, including names, schedules, statuses, attendance ratings and totals. Contact details, signatures, private comments, absence reasons, application evidence and decision notes are withheld. Audit entries show category summaries without private action text. These summaries are not anonymous.",
        "Private messages are available to their sender and recipient. Messages marked for supervision can also be reviewed by authorized administrators and the program head; a review records the reviewer and reason. Private messaging is not end-to-end encrypted.",
        "Authorized program staff can send selected school recipients service-hour reports containing participants' export names, school-account references and individual tutoring and Crew hour changes. A report link can be opened without signing in by anyone who possesses it; administrators can revoke or replace the link. Shared reports exclude tutee details, patrol observations, private adjustment reasons and the recipient list. Issuing or emailing a report does not confirm that the school has credited the hours to its accounts.",
        "The configured hosting, database and email services process information needed to run the website and deliver messages. Website operators with infrastructure access may also access stored data and backups. Ask program management for the providers and storage locations used by your school.",
      ],
    },
    {
      id: "browser-storage",
      title: "Cookies and browser storage",
      paragraphs: [
        "The site uses cookies for sign-in, security and session recovery. NEXT_LOCALE remembers your language and THEME remembers your color preference. Browser local storage remembers interface choices such as collapsed navigation, dismissed notices and management filters.",
        "You can clear cookies and local storage in your browser. This may sign you out or reset preferences; it does not delete records held by the program. Public pages may include externally hosted images or links chosen by program editors. Loading those images or following those links can send request information to the external service, whose own privacy policy applies.",
      ],
    },
    {
      id: "retention",
      title: "Storage and retention",
      paragraphs: [
        "Program information is stored in the website's database, with uploaded files, operational logs and any operator-managed backups stored separately as configured. Access controls and password hashing help protect accounts; infrastructure security and backups are managed by the operator.",
        "Leaving the program, recalling a request or removing access does not automatically erase historical records. Attendance, decisions, appeals, messages, audit history and exact policy acceptance records may remain to support program administration and resolve disputes. Retention periods and backup deletion depend on the school's operating arrangements; contact management for the applicable schedule or a deletion request.",
      ],
    },
    {
      id: "students",
      title: "Students and personal information",
      paragraphs: [
        "This website supports a school program, including students who may be minors. Provide only information needed for the program and avoid including unnecessary sensitive information about yourself or others in free-text answers or messages. Students and parents or guardians can contact program management about privacy questions or requests.",
      ],
    },
    {
      id: "changes",
      title: "Changes to this policy",
      paragraphs: [
        "Updates are published on this page with a revised date. This privacy policy explains information handling; tutor and tutee participation agreements are separate documents. Reading this page does not accept those agreements or change your participation.",
      ],
    },
  ],
};

const zh: PrivacyPolicy = {
  lang: "zh",
  title: "隐私政策",
  introduction:
    "本政策说明你在浏览同伴辅导网站、创建账号或参与项目时，网站如何处理相关信息。",
  updatedLabel: "最近更新",
  contentsLabel: "目录",
  contactTitle: "对你的信息有疑问？",
  contactBody:
    "你可以联系项目管理团队，了解个人信息的处理情况、申请查阅、更正或删除信息，或提出隐私问题。团队可能需要核实你的身份，并确认哪些记录需要保留。请勿发送密码或验证码。",
  contactFallback:
    "如果你没有账号，请通过日常学校联系渠道联系同伴辅导项目团队。已登录的用户也可以通过站内私信联系管理人员。",
  sections: [
    {
      id: "captcha",
      title: "可选的机器人验证",
      paragraphs: [
        "管理人员开启验证码后，学习伙伴和观察员的公开报名与邮件重发会使用阿里云验证码 2.0。开始验证将加载阿里云脚本，收集设备、浏览器、网络及交互信号，并在中国内地进行风险评估。若无法完成验证，请联系项目团队。已有账号登录及邮件中的账号确认无需此验证。",
        "应用仅保存用于频率限制、防重放及短期操作凭证的密钥哈希，不存储原始验证码证明。过期安全记录会在请求到达时分批清理。关闭后，页面刷新设置时会停止发起新的验证；已发送给阿里云的请求无法撤回。",
      ],
    },
    {
      id: "information",
      title: "我们收集的信息",
      paragraphs: [
        "账号与联系信息包括名和姓、选填的常用名和其他语言姓名、用户名、电子邮箱、密码哈希值、验证状态和账号偏好设置。根据表单和参与角色，你还可能提供年级、电话号码、偏好的联系方式或与学校的关系。",
        "项目记录包括报名与申请内容、科目选择与资格、可用时间、辅导安排、出勤、服务时数、面试记录与投票、巡查记录、反馈、纪律记录、申诉和成员资格申请。政策同意记录包括当时同意的正文、版本、签名和时间。报名信息可能在你验证邮箱或完成账号创建前就已保存。",
        "我们保存消息内容、收件人、已读状态、通知与发送记录，以及管理决定和操作审计记录。安全处理会使用验证与账号恢复记录，以及 IP 地址等请求信息，以限制滥用。托管服务也可能保留技术请求与错误日志。",
      ],
    },
    {
      id: "purposes",
      title: "信息的用途",
      paragraphs: [
        "这些信息用于账号访问与恢复、学习伙伴和辅导伙伴匹配、时间安排、出勤与服务时数记录、招募、项目沟通、反馈、申诉和管理审核。安全与审计记录帮助防止滥用并调查问题。",
        "你可以在账号中修改可用的个人资料、邮箱与通知设置。可选邮件通知取决于你的偏好和项目设置；账号安全通知不受可选通知偏好限制。",
        "经管理人员审核的历史记录邀请可使用受邀邮箱、单独的验证码和密码创建个人登录账号。管理人员记录身份审核依据，账号姓名来自已审核的档案。创建此账号不会加入当前项目或接受当前参与协议，个人历史访问仅限于明确归属该账号的记录。",
      ],
    },
    {
      id: "access",
      title: "谁可以访问信息",
      paragraphs: [
        "访问范围取决于角色、参与情况与任务安排。参与者可以访问自己的记录，以及履行辅导或巡查职责所需的信息。获授权的项目人员可以访问管理与审核所需的记录。观察员及离校后获准观察的用户可以查看允许范围内的只读摘要，包括姓名、时间安排、状态、出勤评分和汇总数据。联系方式、签名、私人评论、缺席原因、申请证明材料及决定说明不会显示。审计记录仅显示类别摘要，不包含私人操作说明。这些摘要并非匿名数据。",
        "私信的发送者和接收者可以查看消息。标记为可监督的消息也可由获授权的管理员和项目负责人审核；审核会记录审核人和原因。站内私信不采用端到端加密。",
        "获授权的项目人员可向选定的学校收件人发送服务时数报告，其中包含参与者的导出姓名、学校账号标识以及个人辅导和巡查时数变化。任何持有报告链接的人均可免登录查看，管理员可撤销或更换链接。共享报告不包含学习伙伴详情、巡查观察内容、私人调整原因或收件人名单。生成或发送报告并不表示学校已将时数计入对应账号。",
        "网站配置的托管、数据库和邮件服务会处理运行网站与发送消息所需的信息。拥有基础设施访问权限的网站运营人员也可能访问存储的数据与备份。如需了解学校使用的服务商和存储地点，请联系项目管理团队。",
      ],
    },
    {
      id: "browser-storage",
      title: "Cookie 与浏览器存储",
      paragraphs: [
        "网站使用 Cookie 支持登录、安全功能和会话恢复。NEXT_LOCALE 保存语言选择，THEME 保存配色偏好。浏览器本地存储会保存导航折叠状态、已关闭的提示和管理筛选条件等界面选择。",
        "你可以通过浏览器清除 Cookie 和本地存储。这可能导致退出登录或重置偏好，但不会删除项目保存的记录。公共页面可能包含项目编辑人员选用的外部图片或链接。加载这些图片或打开链接时，请求信息可能发送给外部服务，并受其自身隐私政策约束。",
      ],
    },
    {
      id: "retention",
      title: "存储与保留",
      paragraphs: [
        "项目信息保存在网站数据库中；上传的文件、运行日志及运营人员管理的备份会按实际配置另行存储。访问控制和密码哈希有助于保护账号；基础设施安全与备份由运营人员管理。",
        "退出项目、撤回申请或移除访问权限不会自动清除历史记录。出勤、决定、申诉、消息、审计记录及完整的政策同意记录可能继续保留，以支持项目管理和争议处理。保留期限与备份删除安排取决于学校的运营安排；如需了解适用期限或申请删除，请联系管理团队。",
      ],
    },
    {
      id: "students",
      title: "学生与个人信息",
      paragraphs: [
        "本网站用于学校项目，参与者可能包括未成年学生。请只提供项目所需的信息，避免在自由填写的答案或消息中加入自己或他人不必要的敏感信息。学生、家长或监护人可以就隐私问题或相关申请联系项目管理团队。",
      ],
    },
    {
      id: "changes",
      title: "政策更新",
      paragraphs: [
        "本政策的更新内容会在此页面发布，并注明修订日期。本隐私政策说明信息处理方式；辅导伙伴与学习伙伴的参与协议是独立文件。阅读本页不会构成对参与协议的同意，也不会改变你的参与状态。",
      ],
    },
  ],
};

const es: PrivacyPolicy = {
  lang: "es",
  title: "Política de privacidad",
  introduction:
    "Esta política explica cómo el sitio web de tutoría entre pares trata la información cuando navegas, creas una cuenta o participas en el programa.",
  updatedLabel: "Última actualización",
  contentsLabel: "Contenido",
  contactTitle: "¿Tienes preguntas sobre tu información?",
  contactBody:
    "Comunícate con el equipo de gestión del programa para consultar sobre tu información, solicitar acceso, corrección o eliminación, o plantear una inquietud de privacidad. Es posible que el equipo necesite verificar tu identidad y revisar qué registros deben conservarse. No envíes contraseñas ni códigos de verificación.",
  contactFallback:
    "Si no tienes una cuenta, comunícate con el equipo del programa de tutoría entre pares del colegio mediante tu contacto escolar habitual. Si has iniciado sesión, también puedes usar los mensajes privados para contactar a la gestión.",
  sections: [
    {
      id: "captcha",
      title: "Verificación opcional contra bots",
      paragraphs: [
        "Cuando la gestión activa CAPTCHA, los formularios públicos de registro y reenvío para estudiantes y observadores usan Aliyun CAPTCHA 2.0. Iniciar la verificación carga scripts de Aliyun que recopilan señales del dispositivo, el navegador, la red y la interacción para evaluar riesgos en China continental. Comunícate con el equipo del programa si no puedes completar el desafío. El inicio de sesión en cuentas existentes y la confirmación de cuenta por correo electrónico no requieren esta comprobación.",
        "La aplicación almacena hashes con clave para contadores de abuso, prevención de repetición de pruebas y autorizaciones breves vinculadas a acciones. No almacena pruebas CAPTCHA sin procesar. Los registros de seguridad vencidos se eliminan en lotes acotados a medida que llegan solicitudes. Desactivar CAPTCHA detiene nuevas comprobaciones iniciadas por la aplicación al actualizarse las páginas abiertas; las solicitudes ya enviadas a Aliyun no pueden retirarse.",
      ],
    },
    {
      id: "information",
      title: "Información que recopilamos",
      paragraphs: [
        "La información de cuenta y contacto incluye tu nombre y apellido, nombre preferido opcional y nombre en otro idioma, nombre de usuario, direcciones de correo electrónico, hash de contraseña, estado de verificación y preferencias de cuenta. Según el formulario y tu rol, también puedes proporcionar tu grado, número de teléfono, método de contacto preferido o vínculo con el colegio.",
        "Los registros del programa incluyen respuestas de registro y solicitud, elección de materias y habilitaciones, disponibilidad, asignaciones, asistencia, horas de servicio, notas y votos de entrevistas, observaciones de ronda, comentarios y valoraciones, registros disciplinarios, apelaciones y solicitudes de membresía. Los registros de aceptación de políticas incluyen el texto aceptado, la versión, la firma y la fecha y hora. La información de registro puede almacenarse antes de que verifiques tu correo electrónico o termines de crear una cuenta.",
        "Almacenamos mensajes, destinatarios, estado de lectura, notificaciones y registros de entrega, así como decisiones de gestión e historial de auditoría. El procesamiento de seguridad utiliza registros de verificación y recuperación e información de las solicitudes, como la dirección IP, para limitar abusos. El servicio de alojamiento también puede conservar registros técnicos de solicitudes y errores.",
      ],
    },
    {
      id: "purposes",
      title: "Cómo se utiliza la información",
      paragraphs: [
        "La información respalda el acceso y la recuperación de cuentas, la asignación entre estudiantes y tutores, la programación de horarios, los registros de asistencia y horas de servicio, la selección de participantes, la comunicación del programa, la retroalimentación, las apelaciones y la revisión de gestión. Los registros de seguridad y auditoría ayudan a prevenir usos indebidos e investigar problemas.",
        "Puedes gestionar las opciones disponibles de perfil, correo electrónico y notificaciones en tu cuenta. Los avisos opcionales por correo dependen de tus preferencias y la configuración del programa; los avisos de seguridad de la cuenta se envían independientemente de las preferencias opcionales de notificación.",
        "Las invitaciones de registros históricos revisadas por el personal utilizan el correo invitado, un código de verificación independiente y una contraseña para crear un acceso personal cuando es necesario. El personal registra la evidencia de revisión de identidad; el nombre de la cuenta proviene del archivo revisado. Crear este acceso no te inscribe ni acepta un acuerdo de participación vigente. El acceso histórico personal se limita a los registros que pertenecen explícitamente a tu cuenta.",
      ],
    },
    {
      id: "access",
      title: "Quién puede acceder a la información",
      paragraphs: [
        "El acceso depende del rol, la participación y las asignaciones. Los participantes pueden acceder a sus propios registros y a la información disponible para sus tareas de tutoría o ronda. El personal autorizado del programa puede acceder a los registros necesarios para la gestión y la revisión. Los observadores y antiguos miembros con acceso de solo lectura ven resúmenes permitidos de solo lectura, incluidos nombres, horarios, estados, valoraciones de asistencia y totales. Se ocultan datos de contacto, firmas, comentarios privados, motivos de ausencia, pruebas de solicitud y notas de decisión. Las entradas de auditoría muestran resúmenes por categoría sin texto privado de acciones. Estos resúmenes no son anónimos.",
        "Los mensajes privados están disponibles para su remitente y destinatario. Los mensajes marcados para supervisión también pueden ser revisados por administradores autorizados y el responsable del programa; cada revisión registra al revisor y el motivo. La mensajería privada no cuenta con cifrado de extremo a extremo.",
        "El personal autorizado del programa puede enviar a destinatarios escolares seleccionados informes de horas de servicio que incluyen los nombres para exportación de los participantes, referencias de cuenta escolar y variaciones individuales de horas de tutoría y ronda. Cualquier persona que posea un enlace de informe puede abrirlo sin iniciar sesión; los administradores pueden revocar o reemplazar el enlace. Los informes compartidos excluyen detalles de estudiantes tutorados, observaciones de ronda, motivos privados de los ajustes y la lista de destinatarios. Emitir o enviar un informe por correo no confirma que el colegio haya acreditado las horas en sus cuentas.",
        "Los servicios configurados de alojamiento, base de datos y correo electrónico procesan la información necesaria para operar el sitio web y entregar mensajes. Los operadores del sitio con acceso a la infraestructura también pueden acceder a los datos almacenados y copias de seguridad. Consulta con la gestión del programa los proveedores y ubicaciones de almacenamiento usados por tu colegio.",
      ],
    },
    {
      id: "browser-storage",
      title: "Cookies y almacenamiento del navegador",
      paragraphs: [
        "El sitio utiliza cookies para el inicio de sesión, la seguridad y la recuperación de sesiones. NEXT_LOCALE recuerda tu idioma y THEME recuerda tu preferencia de color. El almacenamiento local del navegador recuerda preferencias de interfaz como la navegación contraída, avisos descartados y filtros de gestión.",
        "Puedes borrar las cookies y el almacenamiento local en tu navegador. Esto puede cerrar tu sesión o restablecer preferencias, pero no elimina los registros conservados por el programa. Las páginas públicas pueden incluir imágenes o enlaces alojados externamente elegidos por los editores del programa. Cargar esas imágenes o seguir esos enlaces puede enviar información de solicitud al servicio externo, cuya propia política de privacidad se aplica.",
      ],
    },
    {
      id: "retention",
      title: "Almacenamiento y conservación",
      paragraphs: [
        "La información del programa se almacena en la base de datos del sitio web, mientras que los archivos subidos, los registros operativos y las copias de seguridad administradas por el operador se almacenan por separado según la configuración. Los controles de acceso y el hash de contraseñas ayudan a proteger las cuentas; el operador gestiona la seguridad de la infraestructura y las copias de seguridad.",
        "Abandonar el programa, retirar una solicitud o revocar el acceso no borra automáticamente los registros históricos. La asistencia, las decisiones, las apelaciones, los mensajes, el historial de auditoría y los registros exactos de aceptación de políticas pueden conservarse para respaldar la administración del programa y resolver disputas. Los plazos de conservación y la eliminación de copias de seguridad dependen de los acuerdos operativos del colegio; comunícate con la gestión para conocer el plazo aplicable o solicitar una eliminación.",
      ],
    },
    {
      id: "students",
      title: "Estudiantes e información personal",
      paragraphs: [
        "Este sitio web respalda un programa escolar que incluye estudiantes que pueden ser menores de edad. Proporciona únicamente la información necesaria para el programa y evita incluir datos sensibles innecesarios sobre ti o sobre terceros en respuestas de texto libre o mensajes. Los estudiantes y sus padres o tutores legales pueden contactar a la gestión del programa por preguntas o solicitudes de privacidad.",
      ],
    },
    {
      id: "changes",
      title: "Cambios en esta política",
      paragraphs: [
        "Las actualizaciones se publican en esta página con una fecha revisada. Esta política de privacidad explica el tratamiento de la información; los acuerdos de participación de tutores y estudiantes son documentos separados. Leer esta página no implica aceptar esos acuerdos ni cambia tu participación.",
      ],
    },
  ],
};

const ja: PrivacyPolicy = {
  lang: "ja",
  title: "プライバシーポリシー",
  introduction:
    "本ポリシーは、ピアチュータリングのウェブサイトを閲覧する際、アカウントを作成する際、またはプログラムに参加する際に情報がどのように取り扱われるかを説明します。",
  updatedLabel: "最終更新日",
  contentsLabel: "目次",
  contactTitle: "個人情報に関するお問い合わせ",
  contactBody:
    "ご自身の情報に関する確認、開示・訂正・削除の依頼、またはプライバシーに関する懸念については、プログラム運営チームへお問い合わせください。本人確認や保持が必要な記録の確認を行う場合があります。パスワードや認証コードは送信しないでください。",
  contactFallback:
    "アカウントをお持ちでない場合は、通常の学校連絡手段を通じて学校のピアチュータリング運営チームへご連絡ください。ログインしている場合は、サイト内のプライベートメッセージからも運営へ連絡できます。",
  sections: [
    {
      id: "captcha",
      title: "任意のボット認証",
      paragraphs: [
        "運営が CAPTCHA を有効にしている場合、公開フォームからの生徒・閲覧者登録および確認メールの再送信には Aliyun CAPTCHA 2.0 が使用されます。認証を開始すると Aliyun のスクリプトが読み込まれ、中国本土でのリスク評価のために端末・ブラウザ・ネットワーク・操作シグナルが収集されます。認証を完了できない場合はプログラムチームにご連絡ください。既存アカウントでのログインやメールによるアカウント確認では、この認証は不要です。",
        "本アプリは不正利用の回数制限、検証結果の再使用防止、および短時間のみ有効な操作別トークンのために鍵付きハッシュのみを保存し、生の CAPTCHA 証明データは保存しません。期限切れのセキュリティ記録はリクエスト受信時に一定件数ずつ削除されます。CAPTCHA を無効にすると開いているページの更新とともに新たな認証開始は停止されますが、すでに Aliyun へ送信されたリクエストを取り消すことはできません。",
      ],
    },
    {
      id: "information",
      title: "収集する情報",
      paragraphs: [
        "アカウントおよび連絡先情報には、氏名（姓・名）、任意の通称名および別言語での氏名、ユーザー名、メールアドレス、パスワードハッシュ、認証状態、アカウント設定が含まれます。フォームや役割に応じて、学年、電話番号、希望する連絡方法、または学校との関係を入力する場合もあります。",
        "プログラム記録には、登録・応募時の回答、選択科目と資格、参加可能時間、割り当て、出席状況、奉仕時間、面接メモと投票、巡回観察記録、フィードバック、規律記録、異議申し立て、メンバー資格申請が含まれます。ポリシー同意記録には、同意した本文、バージョン、署名、日時が保存されます。登録情報はメール認証やアカウント作成が完了する前に保存される場合があります。",
        "また、メッセージ内容、宛先、既読状態、通知と配信記録、運営上の決定、監査ログを保存します。セキュリティ処理では、不正利用を抑止するために認証・復旧記録や IP アドレスなどのリクエスト情報を使用します。ホスティングサービスが技術的なリクエストログやエラーログを保持する場合もあります。",
      ],
    },
    {
      id: "purposes",
      title: "情報の利用目的",
      paragraphs: [
        "収集した情報は、アカウントへのアクセスや復旧、生徒とチューターのマッチング、日程調整、出席および奉仕時間の記録、募集、プログラム内の連絡、フィードバック、異議申し立て、運営審査を支えるために利用されます。セキュリティおよび監査記録は不正利用の防止と問題調査に役立てられます。",
        "プロフィール、メール、通知に関する利用可能な設定はアカウント画面から管理できます。任意のメール通知はご自身の設定とプログラム設定に依存しますが、アカウントのセキュリティ通知は任意通知の設定にかかわらず送信されます。",
        "スタッフが審査した履歴記録への招待では、招待されたメールアドレス、別途発行される認証コード、およびパスワードを使用して必要に応じて個人用のログインアカウントを作成します。スタッフは本人確認審査の記録を保存し、アカウント名は審査済みアーカイブから取得されます。このログインを作成しても現行プログラムへの登録や現行参加規約への同意にはなりません。個人の履歴閲覧は、ご自身のアカウントに明示的に帰属する記録のみに限定されます。",
      ],
    },
    {
      id: "access",
      title: "情報にアクセスできる対象",
      paragraphs: [
        "アクセス範囲は役割、参加状況、割り当てによって決まります。参加者は自身の記録およびチュータリングや巡回業務に必要な情報にアクセスできます。権限を持つプログラムスタッフは運営や審査に必要な記録にアクセスできます。閲覧者および卒業・転出に伴うオブザーバーには、氏名、スケジュール、ステータス、出席評価、合計値など許可された読み取り専用の概要のみが提供されます。連絡先、署名、非公開コメント、欠席理由、応募証明資料、判断メモは非公開となります。監査項目には非公開の操作文面を除いたカテゴリ概要のみが表示されます。これらの概要は匿名データではありません。",
        "プライベートメッセージは送信者と受信者が閲覧できます。監督対象としてマークされたメッセージは、権限を持つ管理者およびプログラム代表も確認でき、確認時には確認者と理由が記録されます。プライベートメッセージはエンドツーエンド暗号化されていません。",
        "権限を持つプログラムスタッフは、選定された学校担当者へ奉仕時間レポートを送信できます。レポートには参加者のレポート出力用氏名、学校アカウント参照情報、および個別のチュータリング・巡回時間の増減が含まれます。レポートリンクは所持している人であればログインなしで閲覧でき、管理者はリンクを無効化または再発行できます。共有レポートには生徒の詳細、巡回観察内容、非公開の調整理由、宛先一覧は含まれません。レポートの発行やメール送信は、学校が奉仕時間を公式に単位・時間として認定したことを保証するものではありません。",
        "導入されているホスティング、データベース、メール配信サービスは、ウェブサイトの運用とメッセージ配信に必要な情報を処理します。インフラへのアクセス権を持つサイト運営者も保存データやバックアップにアクセスできる場合があります。ご利用の学校が採用しているサービス提供者や保存場所についてはプログラム運営チームにお尋ねください。",
      ],
    },
    {
      id: "browser-storage",
      title: "Cookie とブラウザストレージ",
      paragraphs: [
        "本サイトはログイン、セキュリティ、セッション復旧のために Cookie を使用します。NEXT_LOCALE は選択言語を、THEME は配色設定を記憶します。ブラウザのローカルストレージには、折りたたんだナビゲーション、閉じたお知らせ、管理画面のフィルタなどインターフェース設定が保存されます。",
        "ブラウザの設定から Cookie とローカルストレージを削除できます。これによりログアウトや設定のリセットが行われる場合がありますが、プログラム側が保持する記録は削除されません。公開ページにはプログラム編集者が選択した外部でホストされている画像やリンクが含まれることがあります。これらの画像を読み込んだりリンクを開いたりすると、外部サービスにリクエスト情報が送信され、当該サービスのプライバシーポリシーが適用されます。",
      ],
    },
    {
      id: "retention",
      title: "保存と保持期間",
      paragraphs: [
        "プログラム情報はウェブサイトのデータベースに保存され、アップロードされたファイル、運用ログ、運営者が管理するバックアップは運用設定に応じて別途保存されます。アクセス制御とパスワードのハッシュ化によりアカウントを保護し、インフラのセキュリティとバックアップは運営者が管理します。",
        "プログラムからの退会、申請の取り下げ、またはアクセス権の削除を行っても、過去の記録は自動的には消去されません。出席記録、決定、異議申し立て、メッセージ、監査履歴、正確なポリシー同意記録は、プログラム運営の維持や紛争解決のために保持される場合があります。保持期間やバックアップ削除の運用は学校の運営方針により異なります。適用期間の確認や削除の依頼は運営チームへお問い合わせください。",
      ],
    },
    {
      id: "students",
      title: "生徒と個人情報",
      paragraphs: [
        "本ウェブサイトは未成年の生徒を含む学校プログラムを支援するものです。プログラムに必要な情報のみを入力し、自由記述の回答やメッセージにご自身や他者の不要な機微情報を含めないようご注意ください。生徒および保護者の方は、プライバシーに関する質問や要望についてプログラム運営チームへお問い合わせいただけます。",
      ],
    },
    {
      id: "changes",
      title: "本ポリシーの変更",
      paragraphs: [
        "更新内容は改定日とともに本ページで公開されます。本プライバシーポリシーは情報の取り扱いを説明するものであり、チューターおよび生徒の参加規約は別の文書です。本ページを閲覧しても、それらの規約に同意したことや参加状況が変わることはありません。",
      ],
    },
  ],
};

const ko: PrivacyPolicy = {
  lang: "ko",
  title: "개인정보 처리방침",
  introduction:
    "본 방침은 또래 튜터링 웹사이트를 둘러보거나 계정을 생성하거나 프로그램에 참여할 때 정보가 어떻게 처리되는지 설명합니다.",
  updatedLabel: "최종 업데이트",
  contentsLabel: "목차",
  contactTitle: "개인정보에 관한 문의가 있으신가요?",
  contactBody:
    "본인의 정보에 대해 문의하거나 열람·정정·삭제를 요청하거나 개인정보 관련 우려 사항을 제기하려면 프로그램 운영팀에 연락하세요. 팀은 신원을 확인하고 보관해야 하는 기록이 무엇인지 검토할 수 있습니다. 비밀번호나 인증 코드는 보내지 마세요.",
  contactFallback:
    "계정이 없는 경우 평소 사용하는 학교 연락 채널을 통해 학교 또래 튜터링 프로그램 팀에 문의하세요. 로그인한 상태라면 사이트 내 개인 메시지를 통해서도 운영팀에 연락할 수 있습니다.",
  sections: [
    {
      id: "captcha",
      title: "선택적 봇 인증",
      paragraphs: [
        "운영팀이 CAPTCHA를 활성화한 경우, 학생 및 뷰어의 공개 신청과 확인 이메일 재전송에 Aliyun CAPTCHA 2.0이 사용됩니다. 인증을 시작하면 Aliyun 스크립트가 로드되어 중국 본토에서의 위험 평가를 위해 기기, 브라우저, 네트워크 및 상호작용 신호를 수집합니다. 인증을 완료할 수 없다면 프로그램 팀에 문의하세요. 기존 계정 로그인과 이메일 계정 확인에는 이 검증이 필요하지 않습니다.",
        "애플리케이션은 남용 방지 카운터, 인증 증명의 재사용 방지 및 단기 작업별 권한 부여를 위해 키 기반 해시만 저장하며 원본 CAPTCHA 증명은 저장하지 않습니다. 만료된 보안 기록은 요청이 들어올 때 제한된 배치 단위로 삭제됩니다. CAPTCHA를 비활성화하면 열려 있는 페이지가 새로고침됨에 따라 새로운 인증 시도가 중단되지만, 이미 Aliyun으로 전송된 요청은 철회할 수 없습니다.",
      ],
    },
    {
      id: "information",
      title: "수집하는 정보",
      paragraphs: [
        "계정 및 연락처 정보에는 이름과 성, 선택 항목인 선호 이름과 다른 언어 이름, 사용자 이름, 이메일 주소, 비밀번호 해시, 인증 상태 및 계정 환경설정이 포함됩니다. 양식과 역할에 따라 학년, 전화번호, 선호 연락 방법 또는 학교 소속 정보를 제공할 수도 있습니다.",
        "프로그램 기록에는 신청 및 지원 답변, 과목 선택 및 자격, 가능 시간, 배정, 출석, 봉사 시간, 면접 메모 및 투표, 순찰 관찰 기록, 피드백, 징계 기록, 이의 신청 및 멤버십 요청이 포함됩니다. 정책 동의 기록에는 동의한 전문, 버전, 서명 및 시각이 포함됩니다. 신청 정보는 이메일을 인증하거나 계정 생성을 마치기 전에도 저장될 수 있습니다.",
        "메시지, 수신자, 읽음 상태, 알림 및 전송 기록은 물론 운영 결정과 감사 이력도 저장합니다. 보안 처리에서는 남용을 제한하기 위해 인증 및 복구 기록과 IP 주소 같은 요청 정보를 사용합니다. 호스팅 서비스 역시 기술적 요청 및 오류 로그를 보관할 수 있습니다.",
      ],
    },
    {
      id: "purposes",
      title: "정보의 이용 목적",
      paragraphs: [
        "수집된 정보는 계정 접근 및 복구, 학생과 튜터 매칭, 일정 관리, 출석 및 봉사 시간 기록, 모집, 프로그램 소통, 피드백, 이의 신청 및 운영 검토를 지원하는 데 사용됩니다. 보안 및 감사 기록은 오남용을 예방하고 문제를 조사하는 데 도움이 됩니다.",
        "계정에서 사용 가능한 프로필, 이메일 및 알림 설정을 관리할 수 있습니다. 선택적 이메일 알림은 본인의 설정과 프로그램 설정에 따라 발송되며, 계정 보안 알림은 선택 알림 설정과 무관하게 발송됩니다.",
        "운영진이 검토한 과거 기록 초대는 필요 시 초대된 이메일, 별도의 인증 코드 및 비밀번호를 사용해 개인 로그인 계정을 생성합니다. 운영진은 신원 확인 근거를 기록하며, 계정 이름은 검토된 아카이브에서 가져옵니다. 이 로그인을 생성하더라도 현재 프로그램에 등록되거나 현행 참여 약관에 동의하는 것은 아닙니다. 개인 과거 기록 열람은 본인 계정에 명시적으로 귀속된 기록으로 제한됩니다.",
      ],
    },
    {
      id: "access",
      title: "정보에 접근할 수 있는 대상",
      paragraphs: [
        "접근 권한은 역할, 참여 여부 및 배정에 따라 달라집니다. 참여자는 본인 기록과 튜터링 또는 순찰 업무에 제공되는 정보에 접근할 수 있습니다. 권한이 있는 프로그램 운영진은 관리와 검토에 필요한 기록에 접근할 수 있습니다. 뷰어 및 졸업·전출 후 참관 권한을 받은 사용자는 이름, 일정, 상태, 출석 평가 및 합계 등 허용된 읽기 전용 요약을 확인할 수 있습니다. 연락처, 서명, 비공개 메모, 결석 사유, 지원 증빙 및 결정 메모는 공개되지 않습니다. 감사 항목은 비공개 작업 문구 없이 범주 요약만 표시합니다. 이러한 요약은 익명 데이터가 아닙니다.",
        "개인 메시지는 발신자와 수신자가 열람할 수 있습니다. 감독 대상으로 표시된 메시지는 권한이 있는 관리자와 프로그램 대표도 검토할 수 있으며, 검토 시 검토자와 사유가 기록됩니다. 개인 메시지는 종단간 암호화되지 않습니다.",
        "권한이 있는 프로그램 운영진은 지정된 학교 수신자에게 내보내기용 참여자 이름, 학교 계정 참조 및 개인 튜터링·순찰 봉사 시간 변동 내역이 포함된 봉사 시간 보고서를 보낼 수 있습니다. 보고서 링크를 보유한 사람은 로그인 없이 열람할 수 있으며, 관리자는 링크를 철회하거나 교체할 수 있습니다. 공유 보고서에는 학생 세부 정보, 순찰 관찰 내용, 비공개 조정 사유 및 수신자 목록이 제외됩니다. 보고서를 발급하거나 이메일로 전송했다고 해서 학교가 해당 시간을 계정에 공식 반영했음을 의미하지는 않습니다.",
        "설정된 호스팅, 데이터베이스 및 이메일 서비스는 웹사이트 운영과 메시지 전달에 필요한 정보를 처리합니다. 인프라 접근 권한을 가진 웹사이트 운영자도 저장된 데이터와 백업에 접근할 수 있습니다. 학교에서 사용하는 서비스 제공업체와 저장 위치는 프로그램 운영팀에 문의하세요.",
      ],
    },
    {
      id: "browser-storage",
      title: "쿠키 및 브라우저 저장소",
      paragraphs: [
        "본 사이트는 로그인, 보안 및 세션 복구를 위해 쿠키를 사용합니다. NEXT_LOCALE은 언어 설정을, THEME은 색상 테마를 기억합니다. 브라우저 로컬 저장소는 접힌 탐색 메뉴, 닫은 공지 및 관리 필터와 같은 인터페이스 선택 사항을 기억합니다.",
        "브라우저에서 쿠키와 로컬 저장소를 삭제할 수 있습니다. 이 경우 로그아웃되거나 환경설정이 초기화될 수 있지만, 프로그램이 보유한 기록은 삭제되지 않습니다. 공개 페이지에는 프로그램 편집자가 선택한 외부 호스팅 이미지나 링크가 포함될 수 있습니다. 해당 이미지를 불러오거나 링크를 열면 요청 정보가 외부 서비스로 전송될 수 있으며, 해당 서비스의 자체 개인정보 처리방침이 적용됩니다.",
      ],
    },
    {
      id: "retention",
      title: "저장 및 보관 기간",
      paragraphs: [
        "프로그램 정보는 웹사이트 데이터베이스에 저장되며, 업로드된 파일, 운영 로그 및 운영자가 관리하는 백업은 설정에 따라 별도로 저장됩니다. 접근 제어와 비밀번호 해싱으로 계정을 보호하며, 인프라 보안과 백업은 운영자가 관리합니다.",
        "프로그램을 탈퇴하거나 신청을 철회하거나 접근 권한을 제거해도 과거 기록이 자동으로 삭제되지는 않습니다. 출석, 결정, 이의 신청, 메시지, 감사 이력 및 정확한 정책 동의 기록은 프로그램 운영 지원과 분쟁 해결을 위해 유지될 수 있습니다. 보관 기간과 백업 삭제는 학교의 운영 기준에 따라 다르므로, 적용 기준 확인이나 삭제 요청은 운영팀에 문의하세요.",
      ],
    },
    {
      id: "students",
      title: "학생과 개인정보",
      paragraphs: [
        "본 웹사이트는 미성년 학생이 포함될 수 있는 학교 프로그램을 지원합니다. 프로그램에 필요한 정보만 제공하고, 자유 입력 답변이나 메시지에 본인 또는 타인의 불필요한 민감 정보를 포함하지 마세요. 학생 및 학부모·보호자는 개인정보 문의나 요청을 위해 프로그램 운영팀에 연락할 수 있습니다.",
      ],
    },
    {
      id: "changes",
      title: "방침의 변경",
      paragraphs: [
        "변경 사항은 개정 날짜와 함께 이 페이지에 게시됩니다. 본 개인정보 처리방침은 정보 처리 방식을 설명하며, 튜터 및 학생 참여 약관은 별도의 문서입니다. 이 페이지를 읽는다고 해서 해당 약관에 동의하거나 참여 상태가 변경되지는 않습니다.",
      ],
    },
  ],
};

const el: PrivacyPolicy = {
  lang: "el",
  title: "Πολιτική απορρήτου",
  introduction:
    "Η παρούσα πολιτική εξηγεί πώς ο ιστότοπος ομότιμης υποστήριξης χειρίζεται πληροφορίες όταν περιηγείστε, δημιουργείτε λογαριασμό ή συμμετέχετε στο πρόγραμμα.",
  updatedLabel: "Τελευταία ενημέρωση",
  contentsLabel: "Περιεχόμενα",
  contactTitle: "Ερωτήσεις σχετικά με τις πληροφορίες σας;",
  contactBody:
    "Επικοινωνήστε με τη διαχείριση του προγράμματος για ερωτήσεις σχετικά με τις πληροφορίες σας, για αίτημα πρόσβασης, διόρθωσης ή διαγραφής ή για να αναφέρετε ζήτημα απορρήτου. Η ομάδα ενδέχεται να χρειαστεί να επαληθεύσει την ταυτότητά σας και να εξετάσει ποια αρχεία πρέπει να διατηρηθούν. Μην αποστέλλετε κωδικούς πρόσβασης ή κωδικούς επαλήθευσης.",
  contactFallback:
    "Αν δεν διαθέτετε λογαριασμό, επικοινωνήστε με την ομάδα του σχολικού προγράμματος ομότιμης υποστήριξης μέσω του συνηθισμένου σας σχολικού καναλιού. Αν είστε συνδεδεμένοι, μπορείτε επίσης να χρησιμοποιήσετε προσωπικά μηνύματα για να επικοινωνήσετε με τη διαχείριση.",
  sections: [
    {
      id: "captcha",
      title: "Προαιρετική επαλήθευση κατά των bots",
      paragraphs: [
        "Όταν η διαχείριση ενεργοποιεί το CAPTCHA, η δημόσια εγγραφή και η επαναποστολή κωδικών για μαθητές και παρατηρητές χρησιμοποιούν το Aliyun CAPTCHA 2.0. Η έναρξη της επαλήθευσης φορτώνει σενάρια της Aliyun που συλλέγουν σήματα συσκευής, προγράμματος περιήγησης, δικτύου και αλληλεπίδρασης για αξιολόγηση κινδύνου στην ηπειρωτική Κίνα. Επικοινωνήστε με την ομάδα του προγράμματος αν δεν μπορείτε να ολοκληρώσετε τη δοκιμασία. Η σύνδεση σε υπάρχοντα λογαριασμό και η επιβεβαίωση λογαριασμού μέσω email δεν απαιτούν αυτόν τον έλεγχο.",
        "Η εφαρμογή αποθηκεύει μόνο κρυπτογραφικές συνόψεις με κλειδί για μετρητές κατάχρησης, αποτροπή επανάληψης αποδείξεων και βραχύβιες εξουσιοδοτήσεις συνδεδεμένες με ενέργειες. Δεν αποθηκεύει ακατέργαστες αποδείξεις CAPTCHA. Τα ληγμένα αρχεία ασφαλείας διαγράφονται σε μικρές παρτίδες καθώς φτάνουν αιτήματα. Η απενεργοποίηση του CAPTCHA διακόπτει νέους ελέγχους από την εφαρμογή μόλις ανανεωθούν οι ανοιχτές σελίδες· αιτήματα που έχουν ήδη σταλεί στην Aliyun δεν μπορούν να ανακληθούν.",
      ],
    },
    {
      id: "information",
      title: "Πληροφορίες που συλλέγουμε",
      paragraphs: [
        "Οι πληροφορίες λογαριασμού και επικοινωνίας περιλαμβάνουν το όνομα και το επώνυμό σας, προτιμώμενο όνομα και όνομα σε άλλη γλώσσα (προαιρετικά), όνομα χρήστη, διευθύνσεις email, σύνοψη κωδικού πρόσβασης, κατάσταση επαλήθευσης και προτιμήσεις λογαριασμού. Ανάλογα με τη φόρμα και τον ρόλο σας, μπορεί επίσης να δώσετε τάξη, αριθμό τηλεφώνου, προτιμώμενο τρόπο επικοινωνίας ή σχέση με το σχολείο.",
        "Τα αρχεία του προγράμματος περιλαμβάνουν απαντήσεις εγγραφής και αιτήσεων, επιλογές μαθημάτων και πιστοποιήσεις, διαθεσιμότητα, αναθέσεις, παρουσίες, ώρες προσφοράς, σημειώσεις και ψήφους συνεντεύξεων, παρατηρήσεις περιπόλου, σχόλια, πειθαρχικά αρχεία, ενστάσεις και αιτήματα συμμετοχής. Τα αρχεία αποδοχής πολιτικών περιλαμβάνουν το αποδεκτό κείμενο, την έκδοση, την υπογραφή και την ώρα. Οι πληροφορίες εγγραφής μπορούν να αποθηκευτούν πριν επαληθεύσετε το email σας ή ολοκληρώσετε τη δημιουργία λογαριασμού.",
        "Αποθηκεύουμε μηνύματα, παραλήπτες, κατάσταση ανάγνωσης, ειδοποιήσεις και αρχεία παράδοσης, καθώς και αποφάσεις διαχείρισης και ιστορικό ελέγχου. Η επεξεργασία ασφαλείας χρησιμοποιεί αρχεία επαλήθευσης και ανάκτησης καθώς και στοιχεία αιτημάτων, όπως διεύθυνση IP, για τον περιορισμό καταχρήσεων. Η υπηρεσία φιλοξενίας ενδέχεται επίσης να διατηρεί τεχνικά αρχεία καταγραφής αιτημάτων και σφαλμάτων.",
      ],
    },
    {
      id: "purposes",
      title: "Πώς χρησιμοποιούνται οι πληροφορίες",
      paragraphs: [
        "Οι πληροφορίες υποστηρίζουν την πρόσβαση και ανάκτηση λογαριασμού, την αντιστοίχιση μαθητών με βοηθούς, τον προγραμματισμό, τις καταγραφές παρουσιών και ωρών προσφοράς, την επιλογή συμμετεχόντων, την επικοινωνία του προγράμματος, την ανατροφοδότηση, τις ενστάσεις και την αξιολόγηση από τη διαχείριση. Τα αρχεία ασφαλείας και ελέγχου βοηθούν στην αποτροπή κατάχρησης και στη διερεύνηση προβλημάτων.",
        "Μπορείτε να διαχειρίζεστε τις διαθέσιμες ρυθμίσεις προφίλ, email και ειδοποιήσεων στον λογαριασμό σας. Οι προαιρετικές ειδοποιήσεις email εξαρτώνται από τις προτιμήσεις σας και τις ρυθμίσεις του προγράμματος· οι ειδοποιήσεις ασφαλείας λογαριασμού αποστέλλονται ανεξάρτητα από τις προαιρετικές προτιμήσεις ειδοποιήσεων.",
        "Οι προσκλήσεις ιστορικών αρχείων που ελέγχονται από τη διαχείριση χρησιμοποιούν το προσκεκλημένο email, ξεχωριστό κωδικό επαλήθευσης και κωδικό πρόσβασης για τη δημιουργία προσωπικού λογαριασμού σύνδεσης όταν απαιτείται. Το προσωπικό καταγράφει αποδεικτικά στοιχεία ελέγχου ταυτότητας· το όνομα λογαριασμού προέρχεται από το ελεγμένο αρχείο. Η δημιουργία αυτής της σύνδεσης δεν σας εγγράφει στο πρόγραμμα ούτε συνεπάγεται αποδοχή ισχύουσας συμφωνίας συμμετοχής. Η προσωπική ιστορική πρόσβαση περιορίζεται σε αρχεία που ανήκουν ρητά στον λογαριασμό σας.",
      ],
    },
    {
      id: "access",
      title: "Ποιοι έχουν πρόσβαση στις πληροφορίες",
      paragraphs: [
        "Η πρόσβαση εξαρτάται από τον ρόλο, τη συμμετοχή και την ανάθεση. Οι συμμετέχοντες έχουν πρόσβαση στα δικά τους αρχεία και στις πληροφορίες που παρέχονται για τα καθήκοντα υποστήριξης ή περιπόλου τους. Τα εξουσιοδοτημένα στελέχη του προγράμματος έχουν πρόσβαση στα αρχεία που απαιτούνται για τη διαχείριση και τον έλεγχο. Οι παρατηρητές και οι παρατηρητές έπειτα από αποχώρηση από το σχολείο λαμβάνουν επιτρεπόμενες περιλήψεις μόνο για ανάγνωση, όπως ονόματα, προγράμματα, καταστάσεις, αξιολογήσεις παρουσίας και σύνολα. Στοιχεία επικοινωνίας, υπογραφές, ιδιωτικά σχόλια, λόγοι απουσίας, αποδεικτικά αιτήσεων και σημειώσεις αποφάσεων αποκρύπτονται. Οι καταχωρίσεις ελέγχου εμφανίζουν περιλήψεις κατηγοριών χωρίς ιδιωτικό κείμενο ενεργειών. Αυτές οι περιλήψεις δεν είναι ανώνυμες.",
        "Τα προσωπικά μηνύματα είναι προσβάσιμα στον αποστολέα και τον παραλήπτη τους. Μηνύματα με ένδειξη εποπτείας μπορούν επίσης να ελέγχονται από εξουσιοδοτημένους διαχειριστές και τον υπεύθυνο του προγράμματος· κάθε έλεγχος καταγράφει τον ελεγκτή και τον λόγο. Τα προσωπικά μηνύματα δεν διαθέτουν κρυπτογράφηση από άκρο σε άκρο.",
        "Εξουσιοδοτημένα στελέχη του προγράμματος μπορούν να αποστέλλουν σε επιλεγμένους σχολικούς παραλήπτες αναφορές ωρών προσφοράς που περιέχουν τα ονόματα για εξαγωγή των συμμετεχόντων, αναφορές σχολικού λογαριασμού και επιμέρους μεταβολές ωρών υποστήριξης και περιπόλου. Ένας σύνδεσμος αναφοράς μπορεί να ανοιχθεί χωρίς σύνδεση από οποιονδήποτε τον κατέχει· οι διαχειριστές μπορούν να ανακαλέσουν ή να αντικαταστήσουν τον σύνδεσμο. Οι κοινόχρηστες αναφορές εξαιρούν στοιχεία μαθητών, παρατηρήσεις περιπόλου, ιδιωτικούς λόγους προσαρμογής και τη λίστα παραληπτών. Η έκδοση ή αποστολή μιας αναφοράς δεν επιβεβαιώνει ότι το σχολείο έχει πιστώσει τις ώρες στους λογαριασμούς του.",
        "Οι υπηρεσίες φιλοξενίας, βάσης δεδομένων και email που χρησιμοποιεί ο ιστότοπος επεξεργάζονται τις πληροφορίες που απαιτούνται για τη λειτουργία του και την παράδοση μηνυμάτων. Διαχειριστές υποδομής του ιστότοπου ενδέχεται επίσης να έχουν πρόσβαση σε αποθηκευμένα δεδομένα και αντίγραφα ασφαλείας. Ρωτήστε τη διαχείριση του προγράμματος για τους παρόχους και τις τοποθεσίες αποθήκευσης που χρησιμοποιεί το σχολείο σας.",
      ],
    },
    {
      id: "browser-storage",
      title: "Cookies και αποθήκευση προγράμματος περιήγησης",
      paragraphs: [
        "Ο ιστότοπος χρησιμοποιεί cookies για σύνδεση, ασφάλεια και ανάκτηση συνεδρίας. Το NEXT_LOCALE απομνημονεύει τη γλώσσα σας και το THEME απομνημονεύει την προτίμηση χρώματος. Η τοπική αποθήκευση του προγράμματος περιήγησης απομνημονεύει επιλογές διεπαφής, όπως συνεπτυγμένη πλοήγηση, απορριφθείσες ειδοποιήσεις και φίλτρα διαχείρισης.",
        "Μπορείτε να διαγράψετε τα cookies και την τοπική αποθήκευση στο πρόγραμμα περιήγησής σας. Αυτό μπορεί να σας αποσυνδέσει ή να επαναφέρει τις προτιμήσεις, αλλά δεν διαγράφει αρχεία που τηρούνται από το πρόγραμμα. Οι δημόσιες σελίδες ενδέχεται να περιλαμβάνουν εξωτερικά φιλοξενούμενες εικόνες ή συνδέσμους που έχουν επιλέξει οι συντάκτες του προγράμματος. Η φόρτωση αυτών των εικόνων ή το άνοιγμα των συνδέσμων μπορεί να αποστείλει στοιχεία αιτήματος στην εξωτερική υπηρεσία, της οποίας ισχύει η δική της πολιτική απορρήτου.",
      ],
    },
    {
      id: "retention",
      title: "Αποθήκευση και διατήρηση",
      paragraphs: [
        "Οι πληροφορίες του προγράμματος αποθηκεύονται στη βάση δεδομένων του ιστότοπου, ενώ μεταφορτωμένα αρχεία, λειτουργικά αρχεία καταγραφής και τυχόν αντίγραφα ασφαλείας που διαχειρίζεται ο διαχειριστής συστήματος αποθηκεύονται ξεχωριστά ανάλογα με τη ρύθμιση. Οι έλεγχοι πρόσβασης και η κρυπτογράφηση κωδικών βοηθούν στην προστασία λογαριασμών· η ασφάλεια υποδομής και τα αντίγραφα ασφαλείας διαχειρίζονται από τον διαχειριστή συστήματος.",
        "Η αποχώρηση από το πρόγραμμα, η ανάκληση αίτησης ή η αφαίρεση πρόσβασης δεν διαγράφει αυτόματα τα ιστορικά αρχεία. Παρουσίες, αποφάσεις, ενστάσεις, μηνύματα, ιστορικό ελέγχου και ακριβή αρχεία αποδοχής πολιτικών ενδέχεται να διατηρούνται για την υποστήριξη της διαχείρισης του προγράμματος και την επίλυση διαφορών. Οι περίοδοι διατήρησης και η διαγραφή αντιγράφων ασφαλείας εξαρτώνται από τις λειτουργικές ρυθμίσεις του σχολείου· επικοινωνήστε με τη διαχείριση για το ισχύον χρονοδιάγραμμα ή για αίτημα διαγραφής.",
      ],
    },
    {
      id: "students",
      title: "Μαθητές και προσωπικές πληροφορίες",
      paragraphs: [
        "Αυτός ο ιστότοπος υποστηρίζει ένα σχολικό πρόγραμμα στο οποίο ενδέχεται να συμμετέχουν ανήλικοι μαθητές. Παρέχετε μόνο τις πληροφορίες που απαιτούνται για το πρόγραμμα και αποφύγετε να συμπεριλαμβάνετε περιττές ευαίσθητες πληροφορίες για εσάς ή άλλους σε απαντήσεις ελεύθερου κειμένου ή μηνύματα. Οι μαθητές και οι γονείς ή κηδεμόνες μπορούν να επικοινωνήσουν με τη διαχείριση του προγράμματος για ερωτήσεις ή αιτήματα απορρήτου.",
      ],
    },
    {
      id: "changes",
      title: "Αλλαγές στην παρούσα πολιτική",
      paragraphs: [
        "Οι ενημερώσεις δημοσιεύονται σε αυτή τη σελίδα με αναθεωρημένη ημερομηνία. Η παρούσα πολιτική απορρήτου εξηγεί τον χειρισμό πληροφοριών· οι συμφωνίες συμμετοχής βοηθών και μαθητών αποτελούν ξεχωριστά έγγραφα. Η ανάγνωση αυτής της σελίδας δεν συνιστά αποδοχή αυτών των συμφωνιών ούτε μεταβάλλει τη συμμετοχή σας.",
      ],
    },
  ],
};

const de: PrivacyPolicy = {
  lang: "de",
  title: "Datenschutzerklärung",
  introduction:
    "Diese Erklärung erläutert, wie die Peer-Tutoring-Website Informationen verarbeitet, wenn Sie die Seite besuchen, ein Konto erstellen oder am Programm teilnehmen.",
  updatedLabel: "Zuletzt aktualisiert",
  contentsLabel: "Inhalt",
  contactTitle: "Fragen zu Ihren Daten?",
  contactBody:
    "Wenden Sie sich an das Programmleitungsteam, um Auskunft über Ihre Daten zu erhalten, Berichtigung oder Löschung zu beantragen oder ein Datenschutzanliegen zu melden. Das Team muss gegebenenfalls Ihre Identität prüfen und feststellen, welche Aufzeichnungen aufbewahrt werden müssen. Senden Sie keine Passwörter oder Bestätigungscodes.",
  contactFallback:
    "Wenn Sie kein Konto besitzen, wenden Sie sich über Ihren gewohnten schulischen Kontaktweg an das Peer-Tutoring-Programmteam der Schule. Wenn Sie angemeldet sind, können Sie die Leitung auch über private Nachrichten erreichen.",
  sections: [
    {
      id: "captcha",
      title: "Optionale Bot-Verifizierung",
      paragraphs: [
        "Wenn die Leitung CAPTCHA aktiviert, nutzen öffentliche Anmeldungen und Code-Neuversendungen für Lernende und Betrachter Aliyun CAPTCHA 2.0. Beim Starten der Verifizierung werden Skripte von Aliyun geladen, die Geräte-, Browser-, Netzwerk- und Interaktionssignale zur Risikobewertung auf dem chinesischen Festland erfassen. Wenden Sie sich an das Programmteam, wenn Sie die Prüfung nicht abschließen können. Für die Anmeldung bestehender Konten und die Kontobestätigung per E-Mail ist diese Prüfung nicht erforderlich.",
        "Die Anwendung speichert lediglich Hashes mit geheimem Schlüssel für Missbrauchszähler, den Schutz vor Wiederverwendung von Nachweisen und kurzlebige, aktionsgebundene Freigaben. Rohe CAPTCHA-Nachweise werden nicht gespeichert. Abgelaufene Sicherheitsdatensätze werden bei eingehenden Anfragen schrittweise in kleinen Paketen entfernt. Das Deaktivieren von CAPTCHA beendet neue anwendungsseitige Prüfungen, sobald geöffnete Seiten aktualisiert werden; bereits an Aliyun gesendete Anfragen können nicht zurückgerufen werden.",
      ],
    },
    {
      id: "information",
      title: "Welche Informationen wir erfassen",
      paragraphs: [
        "Zu den Konto- und Kontaktdaten gehören Vor- und Nachname, optionaler bevorzugter Name und Name in einer anderen Sprache, Benutzername, E-Mail-Adressen, Passwort-Hash, Verifizierungsstatus und Kontoeinstellungen. Je nach Formular und Rolle können Sie außerdem Jahrgangsstufe, Telefonnummer, bevorzugte Kontaktmethode oder Schulzugehörigkeit angeben.",
        "Programmaufzeichnungen umfassen Anmelde- und Bewerbungsantworten, Fächerwahlen und Qualifikationen, Verfügbarkeiten, Zuteilungen, Anwesenheiten, Servicestunden, Gesprächsnotizen und Abstimmungen, Rundgangbeobachtungen, Rückmeldungen, Disziplinareinträge, Einsprüche und Mitgliedschaftsanträge. Nachweise über die Zustimmung zu Richtlinien enthalten den akzeptierten Text, die Version, die Signatur und den Zeitpunkt. Anmeldedaten können bereits gespeichert werden, bevor Sie Ihre E-Mail-Adresse bestätigen oder die Kontoerstellung abschließen.",
        "Wir speichern Nachrichten, Empfänger, Lesestatus, Benachrichtigungen und Zustellprotokolle sowie Leitungsentscheidungen und den Prüfverlauf. Sicherheitsprozesse nutzen Verifizierungs- und Wiederherstellungsdatensätze sowie Anfrageinformationen wie eine IP-Adresse zur Missbrauchsabwehr. Der Hosting-Dienst kann zudem technische Anfrage- und Fehlerprotokolle aufbewahren.",
      ],
    },
    {
      id: "purposes",
      title: "Wie Informationen verwendet werden",
      paragraphs: [
        "Die Informationen unterstützen Kontozugriff und -wiederherstellung, die Zuteilung von Lernenden und Tutoren, Terminplanung, Anwesenheits- und Servicestundennachweise, Bewerbungen, Programmkommunikation, Feedback, Einsprüche und Prüfungen durch die Leitung. Sicherheits- und Prüfprotokolle helfen, Missbrauch zu verhindern und Probleme aufzuklären.",
        "Verfügbare Profil-, E-Mail- und Benachrichtigungseinstellungen können Sie in Ihrem Konto verwalten. Optionale E-Mail-Hinweise richten sich nach Ihren Einstellungen und den Programmeinstellungen; sicherheitsrelevante Kontohinweise werden unabhängig von optionalen Benachrichtigungseinstellungen gesendet.",
        "Von der Leitung geprüfte Einladungen für historische Aufzeichnungen nutzen bei Bedarf die eingeladene E-Mail-Adresse, einen separaten Bestätigungscode und ein Passwort, um einen persönlichen Zugang zu erstellen. Das Team dokumentiert die Identitätsprüfung; der Kontoname stammt aus dem geprüften Archiv. Das Erstellen dieses Zugangs meldet Sie weder für das Programm an noch akzeptiert es eine aktuelle Teilnahmevereinbarung. Der persönliche historische Zugriff beschränkt sich auf Datensätze, die Ihrem Konto ausdrücklich zugeordnet sind.",
      ],
    },
    {
      id: "access",
      title: "Wer auf Informationen zugreifen kann",
      paragraphs: [
        "Der Zugriff hängt von Rolle, Teilnahme und Zuteilung ab. Teilnehmende können ihre eigenen Aufzeichnungen sowie die für ihre Tutoring- oder Rundgangaufgaben bereitgestellten Informationen einsehen. Befugte Programmverantwortliche haben Zugriff auf Daten, die für Leitung und Prüfung benötigt werden. Betrachter sowie Beobachtende nach Schulabgang erhalten zulässige schreibgeschützte Übersichten mit Namen, Zeitplänen, Statusangaben, Anwesenheitsbewertungen und Summen. Kontaktdaten, Signaturen, private Kommentare, Abwesenheitsgründe, Bewerbungsnachweise und Entscheidungsnotizen werden zurückgehalten. Einträge im Aktivitätsprotokoll zeigen Kategorieübersichten ohne private Aktionstexte. Diese Übersichten sind nicht anonym.",
        "Private Nachrichten sind für Absender und Empfänger sichtbar. Zur Aufsicht markierte Nachrichten können zusätzlich von befugten Administratoren und dem Programmleiter eingesehen werden; jede Einsicht protokolliert Prüfer und Begründung. Private Nachrichten sind nicht Ende-zu-Ende-verschlüsselt.",
        "Befugte Programmverantwortliche können ausgewählten Schulempfängern Servicestundenberichte mit für den Export hinterlegten Namen der Teilnehmenden, Referenzen zu Schulkonten sowie einzelnen Änderungen der Tutoring- und Rundgangstunden zusenden. Ein Berichtslink kann von jeder Person, die ihn besitzt, ohne Anmeldung geöffnet werden; Administratoren können den Link widerrufen oder ersetzen. Geteilte Berichte enthalten keine Angaben zu Lernenden, keine Rundgangbeobachtungen, keine privaten Anpassungsgründe und keine Empfängerliste. Das Erstellen oder Versenden eines Berichts bestätigt nicht, dass die Schule die Stunden ihren Konten gutgeschrieben hat.",
        "Die eingesetzten Hosting-, Datenbank- und E-Mail-Dienste verarbeiten Informationen, die für den Betrieb der Website und den Versand von Nachrichten nötig sind. Website-Betreibende mit Infrastrukturzugang können ebenfalls auf gespeicherte Daten und Backups zugreifen. Fragen Sie das Programmleitungsteam nach den von Ihrer Schule genutzten Anbietern und Speicherorten.",
      ],
    },
    {
      id: "browser-storage",
      title: "Cookies und Browser-Speicher",
      paragraphs: [
        "Die Website verwendet Cookies für Anmeldung, Sicherheit und Sitzungswiederherstellung. NEXT_LOCALE speichert Ihre Sprachwahl und THEME Ihre Farbwahl. Der lokale Browser-Speicher merkt sich Oberflächeneinstellungen wie eingeklappte Navigation, geschlossene Hinweise und Verwaltungsfilter.",
        "Sie können Cookies und lokalen Speicher in Ihrem Browser löschen. Dies kann Sie abmelden oder Einstellungen zurücksetzen, löscht jedoch keine vom Programm gespeicherten Aufzeichnungen. Öffentliche Seiten können extern gehostete Bilder oder Links enthalten, die von Programmredakteuren ausgewählt wurden. Beim Laden solcher Bilder oder beim Folgen solcher Links können Anfragedaten an den externen Dienst übermittelt werden, für den dessen eigene Datenschutzerklärung gilt.",
      ],
    },
    {
      id: "retention",
      title: "Speicherung und Aufbewahrung",
      paragraphs: [
        "Programminformationen werden in der Datenbank der Website gespeichert; hochgeladene Dateien, Betriebsprotokolle sowie vom Betreiber verwaltete Backups werden je nach Konfiguration getrennt gespeichert. Zugriffskontrollen und Passwort-Hashing schützen Konten; Infrastruktursicherheit und Backups liegen in der Verantwortung des Betreibers.",
        "Das Verlassen des Programms, das Zurückziehen eines Antrags oder der Entzug des Zugriffs löscht historische Aufzeichnungen nicht automatisch. Anwesenheiten, Entscheidungen, Einsprüche, Nachrichten, Aktivitätsprotokolle und genaue Nachweise über Zustimmungen zu Richtlinien können zur Programmverwaltung und Streitbeilegung erhalten bleiben. Aufbewahrungsfristen und Backup-Löschungen richten sich nach den organisatorischen Regelungen der Schule; wenden Sie sich für die geltenden Fristen oder einen Löschantrag an die Leitung.",
      ],
    },
    {
      id: "students",
      title: "Schülerinnen, Schüler und personenbezogene Daten",
      paragraphs: [
        "Diese Website unterstützt ein Schulprogramm, an dem auch minderjährige Schülerinnen und Schüler teilnehmen können. Geben Sie nur für das Programm erforderliche Informationen an und vermeiden Sie unnötige sensible Angaben über sich oder andere in Freitextfeldern oder Nachrichten. Schülerinnen, Schüler sowie Eltern oder Erziehungsberechtigte können sich bei Datenschutzfragen oder -anfragen an das Programmleitungsteam wenden.",
      ],
    },
    {
      id: "changes",
      title: "Änderungen dieser Erklärung",
      paragraphs: [
        "Aktualisierungen werden auf dieser Seite mit einem überarbeiteten Datum veröffentlicht. Diese Datenschutzerklärung erläutert den Umgang mit Informationen; Teilnahmevereinbarungen für Tutoren und Lernende sind gesonderte Dokumente. Das Lesen dieser Seite stellt keine Zustimmung zu diesen Vereinbarungen dar und ändert Ihre Teilnahme nicht.",
      ],
    },
  ],
};

const fr: PrivacyPolicy = {
  lang: "fr",
  title: "Politique de confidentialité",
  introduction:
    "Cette politique explique comment le site web de tutorat entre pairs traite les informations lorsque vous naviguez, créez un compte ou participez au programme.",
  updatedLabel: "Dernière mise à jour",
  contentsLabel: "Sommaire",
  contactTitle: "Des questions sur vos informations ?",
  contactBody:
    "Contactez l’équipe de gestion du programme pour poser une question sur vos informations, demander l’accès, la rectification ou la suppression de données, ou signaler une préoccupation liée à la confidentialité. L’équipe peut devoir vérifier votre identité et déterminer quels enregistrements doivent être conservés. N’envoyez pas de mots de passe ni de codes de vérification.",
  contactFallback:
    "Si vous n’avez pas de compte, contactez l’équipe du programme de tutorat entre pairs de l’école via votre canal scolaire habituel. Si vous êtes connecté, vous pouvez également utiliser la messagerie privée pour contacter la gestion.",
  sections: [
    {
      id: "captcha",
      title: "Vérification anti-bot facultative",
      paragraphs: [
        "Lorsque la gestion active CAPTCHA, l’inscription publique et le renvoi de code pour les élèves et observateurs utilisent Aliyun CAPTCHA 2.0. Le lancement de la vérification charge des scripts Aliyun qui collectent des signaux liés à l’appareil, au navigateur, au réseau et à l’interaction pour évaluer les risques en Chine continentale. Contactez l’équipe du programme si vous ne parvenez pas à valider le défi. La connexion à un compte existant et la confirmation de compte par e-mail ne nécessitent pas ce contrôle.",
        "L’application stocke uniquement des empreintes cryptographiques à clé pour les compteurs d’abus, la prévention de réutilisation des preuves et des autorisations temporaires liées à une action. Elle ne stocke pas de preuves CAPTCHA brutes. Les enregistrements de sécurité expirés sont supprimés par petits lots au fil des requêtes. La désactivation de CAPTCHA interrompt les nouveaux contrôles initiés par l’application à mesure que les pages ouvertes se rechargent ; les requêtes déjà transmises à Aliyun ne peuvent pas être rappelées.",
      ],
    },
    {
      id: "information",
      title: "Informations que nous collectons",
      paragraphs: [
        "Les informations de compte et de contact comprennent votre prénom et votre nom, un prénom d’usage facultatif et un nom dans une autre langue, votre nom d’utilisateur, vos adresses e-mail, l’empreinte de votre mot de passe, l’état de vérification et les préférences du compte. Selon le formulaire et votre rôle, vous pouvez également indiquer votre niveau scolaire, votre numéro de téléphone, votre moyen de contact préféré ou votre lien avec l’école.",
        "Les dossiers du programme incluent les réponses d’inscription et de candidature, les choix de matières et qualifications, les disponibilités, les affectations, les présences, les heures de service, les notes et votes d’entretien, les observations de ronde, les retours, les dossiers disciplinaires, les recours et les demandes d’adhésion. Les enregistrements d’acceptation des politiques incluent le texte accepté, la version, la signature et la date et l’heure. Les informations d’inscription peuvent être enregistrées avant la vérification de votre e-mail ou la finalisation de votre compte.",
        "Nous conservons les messages, les destinataires, l’état de lecture, les notifications et les journaux d’envoi, ainsi que les décisions de gestion et le journal d’audit. Les traitements de sécurité utilisent des enregistrements de vérification et de récupération ainsi que des données de requête, comme l’adresse IP, afin de limiter les abus. Le service d’hébergement peut aussi conserver des journaux techniques de requêtes et d’erreurs.",
      ],
    },
    {
      id: "purposes",
      title: "Utilisation des informations",
      paragraphs: [
        "Les informations permettent l’accès au compte et sa récupération, la mise en relation entre élèves et tuteurs, la planification, le suivi des présences et des heures de service, le recrutement, la communication du programme, les retours, les recours et les examens de gestion. Les journaux de sécurité et d’audit aident à prévenir les abus et à analyser les incidents.",
        "Vous pouvez gérer les paramètres disponibles de profil, d’e-mail et de notification dans votre compte. Les avis facultatifs par e-mail dépendent de vos préférences et des paramètres du programme ; les alertes de sécurité du compte sont envoyées indépendamment de vos préférences facultatives.",
        "Les invitations d’archives historiques examinées par l’équipe utilisent l’adresse e-mail invitée, un code de vérification distinct et un mot de passe pour créer un accès personnel si nécessaire. L’équipe enregistre les éléments de vérification d’identité ; le nom du compte provient des archives vérifiées. La création de cet accès ne vous inscrit pas au programme et n’implique pas l’acceptation d’une convention de participation en vigueur. L’accès historique personnel est limité aux dossiers appartenant explicitement à votre compte.",
      ],
    },
    {
      id: "access",
      title: "Qui peut accéder aux informations",
      paragraphs: [
        "L’accès dépend du rôle, de la participation et des affectations. Les participants peuvent consulter leurs propres dossiers et les informations mises à disposition pour leurs activités de tutorat ou de ronde. Les responsables autorisés du programme peuvent accéder aux dossiers nécessaires à la gestion et aux vérifications. Les observateurs et les anciens membres disposant d’un accès en lecture seule reçoivent des synthèses autorisées, comprenant noms, emplois du temps, statuts, évaluations de présence et totaux. Les coordonnées, signatures, commentaires privés, motifs d’absence, justificatifs de candidature et notes de décision ne sont pas affichés. Les entrées d’audit présentent des résumés par catégorie sans texte d’action privé. Ces synthèses ne sont pas anonymes.",
        "Les messages privés sont accessibles à leur expéditeur et à leur destinataire. Les messages signalés pour supervision peuvent également être consultés par les administrateurs autorisés et le responsable du programme ; toute consultation enregistre le réviseur et le motif. La messagerie privée n’est pas chiffrée de bout en bout.",
        "Les responsables autorisés du programme peuvent transmettre à des destinataires scolaires sélectionnés des rapports d’heures de service contenant les noms des participants destinés à l’export, les références de compte scolaire et les variations individuelles d’heures de tutorat et de ronde. Toute personne disposant du lien du rapport peut l’ouvrir sans se connecter ; les administrateurs peuvent révoquer ou remplacer ce lien. Les rapports partagés excluent les détails sur les élèves tutorés, les observations de ronde, les motifs privés d’ajustement et la liste des destinataires. L’émission ou l’envoi d’un rapport ne confirme pas que l’école a crédité les heures sur ses comptes.",
        "Les services d’hébergement, de base de données et de messagerie électronique utilisés traitent les informations nécessaires au fonctionnement du site et à l’envoi des messages. Les opérateurs du site disposant d’un accès à l’infrastructure peuvent aussi accéder aux données stockées et aux sauvegardes. Demandez à l’équipe de gestion du programme quels fournisseurs et lieux de stockage sont utilisés par votre école.",
      ],
    },
    {
      id: "browser-storage",
      title: "Cookies et stockage du navigateur",
      paragraphs: [
        "Le site utilise des cookies pour la connexion, la sécurité et la reprise de session. NEXT_LOCALE mémorise votre langue et THEME mémorise votre préférence de couleur. Le stockage local du navigateur mémorise des choix d’interface tels que la navigation réduite, les avis fermés et les filtres de gestion.",
        "Vous pouvez effacer les cookies et le stockage local dans votre navigateur. Cela peut vous déconnecter ou réinitialiser vos préférences, sans supprimer les dossiers conservés par le programme. Les pages publiques peuvent contenir des images ou liens hébergés à l’extérieur choisis par les éditeurs du programme. Charger ces images ou suivre ces liens peut transmettre des données de requête au service externe, dont la propre politique de confidentialité s’applique.",
      ],
    },
    {
      id: "retention",
      title: "Stockage et conservation",
      paragraphs: [
        "Les informations du programme sont stockées dans la base de données du site, tandis que les fichiers importés, les journaux opérationnels et les sauvegardes gérées par l’opérateur sont stockés séparément selon la configuration. Les contrôles d’accès et le hachage des mots de passe contribuent à protéger les comptes ; la sécurité de l’infrastructure et les sauvegardes sont gérées par l’opérateur.",
        "Quitter le programme, retirer une demande ou supprimer un accès n’efface pas automatiquement les archives historiques. Les présences, décisions, recours, messages, historiques d’audit et preuves exactes d’acceptation de politiques peuvent être conservés pour assurer l’administration du programme et résoudre d’éventuels litiges. Les durées de conservation et la suppression des sauvegardes dépendent des dispositions de l’école ; contactez la gestion pour connaître le calendrier applicable ou demander une suppression.",
      ],
    },
    {
      id: "students",
      title: "Élèves et informations personnelles",
      paragraphs: [
        "Ce site soutient un programme scolaire auquel peuvent participer des élèves mineurs. Ne fournissez que les informations nécessaires au programme et évitez d’inclure des données sensibles inutiles vous concernant ou concernant autrui dans les réponses libres ou les messages. Les élèves ainsi que leurs parents ou tuteurs légaux peuvent contacter l’équipe de gestion du programme pour toute question ou demande relative à la confidentialité.",
      ],
    },
    {
      id: "changes",
      title: "Modifications de cette politique",
      paragraphs: [
        "Les mises à jour sont publiées sur cette page avec une date révisée. Cette politique de confidentialité explique le traitement des informations ; les conventions de participation des tuteurs et des élèves sont des documents distincts. Consulter cette page ne vaut pas acceptation de ces conventions et ne modifie pas votre participation.",
      ],
    },
  ],
};

const PRIVACY_POLICY: Record<Locale, PrivacyPolicy> = {
  en,
  zh,
  es,
  ja,
  ko,
  el,
  de,
  fr,
};

/** Resolve localized Privacy Policy copy across all bundled locales, falling back to English for custom locales. */
export function getPrivacyPolicy(locale: string): PrivacyPolicy {
  return isLocale(locale) ? PRIVACY_POLICY[locale] : en;
}
