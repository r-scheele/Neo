# Dynamic forms and conversational editing

[#144](https://github.com/r-scheele/Neo/issues/144) makes form structure editable while
preserving published versions and submissions.

The backend renders forms from a programme's immutable definition. An owned draft keeps
the definition version and form key it started with. Validation handles ordered sections,
repeating rows, conditions and typed answers. Before submission, the server enforces
required fields, repeat bounds, ownership, registration deadlines and duplicate rules.
The football template supplies the existing 18-player limit from its definition. Form
authors can choose required questions to detect duplicates within a programme. The
programme lock makes duplicate checking, roster updates and submission one transaction.

A submission-scoped link recovers, saves and submits its own draft. Recovery returns
the editable answers and the immutable rendering schema. Saves require the current
revision. A completed submission returns a receipt containing its ID, status and
submission time. The programme's existing transition enforces capacity and runs approval.

Conversational edits resolve to bounded typed operations on a selected form. Neo returns
a deterministic preview and compatibility changes. The saved draft must match the
expected digest before updates apply. Publication uses the existing application
lifecycle and requires confirmation tied to the reviewed version and digest. A new
default deadline applies to instances created from that version. Changes to the
capacity policy require separate acknowledgement through the application lifecycle.

The rendering projection includes ordered steps, an optional accent color and
published payment rules. Calculated questions sum validated numeric answers from
their own section. They are read-only when displayed. Attachments include image
and signature capture, with MIME and size limits. #148 supplies the trusted
submission-scoped upload lookup at save and submit. #149 supplies verified payment
status. The form engine never interprets submitted answers as proof of payment.

#145 consumes the rendering projection. #147 supplies the public route for starting
a draft and issues its submission-scoped link through the existing access capability.
#150 supplies natural-language routing to the typed form edit operations. The engine
validates the operations through the existing compiler before saving any change.
New drafts check condition operands against the source question type. Existing
published definitions keep their original rendering rules and canonical digest.
