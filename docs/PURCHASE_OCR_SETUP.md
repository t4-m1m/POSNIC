# SamarinaPOS supplier-document OCR setup

The purchase-document reader uses AWS Textract for supplier invoices and delivery notes.

## Required server settings

- `AWS_REGION` (or `AWS_DEFAULT_REGION`): AWS region used by Textract.
- `PURCHASE_OCR_S3_BUCKET`: private, same-region S3 bucket used only as temporary input for scanned multi-page PDFs.
- `PURCHASE_OCR_VISION_MODEL_ID` (optional): an image-capable Amazon Bedrock model enabled in the account. When configured, image imports and scanned PDFs with no extractable text are first sent to this model for mixed-language / Chinese / handwritten extraction (the selected model must support image and PDF document input); Textract remains the fallback.

The existing `ORDER_PHOTO_AWS_ACCESS_KEY_ID` and `ORDER_PHOTO_AWS_SECRET_ACCESS_KEY` variables may be used for Textract image credentials. Otherwise use the server's normal AWS credential chain / instance role.

## IAM permissions

Grant the server role only the required actions:

- Textract: `textract:AnalyzeExpense`, `textract:StartExpenseAnalysis`, `textract:GetExpenseAnalysis`
- S3 on the one OCR bucket/prefix: `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject`
- If Bedrock vision is enabled: `bedrock:InvokeModel` for the exact configured model.

Keep Block Public Access enabled, use server-side encryption, and apply a short lifecycle expiration to the `purchase-ocr/` prefix as a safety net. The application deletes each temporary PDF in a `finally` block after Textract finishes.

## Recognition and safety

- Scanned multi-page PDFs use asynchronous Textract Expense Analysis; each returned page is combined before reconciliation.
- Selectable-text PDFs are parsed locally first. Scanned PDFs require the temporary S3 bucket setting.
- Chinese colour terms (including 咖啡, 酒紅, 紫红, 卡其绿色, 杏色, 黑色 and 蓝色) are normalized while original text is retained in the audit. For higher-quality Chinese character and handwriting recognition on image uploads, enable the optional Bedrock vision model.
- OCR is a suggestion, not an accounting authority. Unknown quantities and prices remain blank; discrepancies are shown for manual review.
- A purchase order or linked delivery note never changes stock. Only the existing receiving workflow updates stock after goods are physically received.
