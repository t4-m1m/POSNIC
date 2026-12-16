# Achats V2 · Reconnaissance documentaire locale

La reconnaissance des documents fournisseurs utilise Tesseract.js et les modèles LSTM multilingues. Elle s'exécute dans le processus API local de SamarinaPOS.

## Fonctionnement

- Formats : PDF texte, PDF scanné multipage, JPG et PNG.
- Langues intégrées à la configuration OCR : français, anglais, chinois simplifié, chinois traditionnel et arabe.
- Les modèles de langue sont récupérés automatiquement par Tesseract.js lors de leur première utilisation puis mis en cache localement.
- Les PDF scannés sont rendus page par page, puis reconnus localement.
- La reconnaissance prépare des suggestions et des rapprochements catalogue ; elle ne crée aucun article, ne fusionne aucune variante et ne modifie jamais le stock.
- Chaque ligne et chaque écart doivent être vérifiés avant de créer une réception.

## Configuration

Aucune configuration manuelle n'est nécessaire. Aucun compte AWS, Textract, Bedrock, bucket S3, clé API ou service OCR payant n'est requis.

La dépendance OCR et le moteur de rendu PDF sont installés avec les dépendances de l'application lors de la compilation normale de SamarinaPOS. Les fichiers de langue sont mis en cache automatiquement par Tesseract.js.

## Limites

L'OCR local peut mal lire les écritures manuscrites, les documents inclinés, les scans flous ou les tableaux sans séparateurs. Les suggestions restent des propositions : les quantités, références, prix, couleurs, tailles et totaux doivent être contrôlés par l'utilisateur. Pour les documents manuscrits, la reconnaissance n'est pas garantie.

Les imports PDF sont limités à 40 pages par document et les imports restent soumis à la limite de taille de l'interface.
