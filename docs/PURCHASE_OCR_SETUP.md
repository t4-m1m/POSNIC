# Achats V2 · Reconnaissance documentaire locale

La reconnaissance des documents fournisseurs utilise Tesseract.js et les modèles LSTM multilingues. Le moteur et ses données de langue sont embarqués dans l'application SamarinaPOS.

## Fonctionnement

- Formats : PDF texte, PDF scanné multipage, JPG et PNG.
- Langues embarquées : français, anglais, chinois simplifié, chinois traditionnel et arabe.
- Les modèles OCR sont inclus dans les dépendances de production et copiés automatiquement dans le moteur pendant l'installation normale de compilation.
- Les PDF scannés sont rendus page par page et reconnus localement.
- Aucune donnée fournisseur n'est envoyée à un service OCR distant.
- La reconnaissance prépare des suggestions et des rapprochements catalogue ; elle ne crée aucun article, ne fusionne aucune variante et ne modifie jamais le stock.
- Chaque ligne et chaque écart doivent être vérifiés avant de créer une réception.

## Configuration

Aucune configuration manuelle n'est nécessaire. Aucun compte AWS, Textract, Bedrock, bucket S3, clé API, accès Internet au moment de l'OCR ou service OCR payant n'est requis.

Les modèles linguistiques sont intégrés à la compilation standard de SamarinaPOS. Le moteur est disponible localement dès l'installation.

## Limites

L'OCR imprimé fonctionne mieux sur des documents nets, droits et bien contrastés. Les écritures manuscrites, scans flous, tableaux complexes et descriptions très stylisées peuvent être mal reconnus ; aucune exactitude parfaite ne peut être garantie. Les suggestions restent des propositions : les quantités, références, prix, couleurs, tailles et totaux doivent être contrôlés par l'utilisateur.

Les imports PDF sont limités à 40 pages par document et les imports restent soumis à la limite de taille de l'interface.
