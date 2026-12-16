# Achats V2 · Scan facture → Catalogue → Stock

SamarinaPOS utilise un moteur PaddleOCR local, embarqué dans la compilation Windows, pour lire les documents fournisseurs et préparer directement les articles et leurs réceptions.

## Moteur et langues

- PaddleOCR PP-OCRv5 CPU avec modèles dédiés au chinois simplifié, chinois traditionnel, français, turc et arabe ; les modèles couvrent également les caractères latins et l'anglais.
- Tesseract.js reste uniquement un moteur de secours si le sidecar PaddleOCR n'est pas présent.
- Les modèles sont téléchargés et intégrés pendant la compilation Windows. L'OCR en magasin ne dépend d'aucun service OCR distant ni d'un GPU NVIDIA.
- PDF texte, PDF scanné multipage (jusqu'à 40 pages), JPG, PNG et WebP ; taille maximale 20 Mo.

## Nouveau flux Achats

1. Importer la facture, détecter le fournisseur, la date, la devise, les références, les descriptions, les couleurs, les tailles, les quantités et les prix.
2. Rapprocher les lignes du catalogue : une correspondance existante devient un restock, une ligne inconnue devient une proposition de création d'article.
3. Générer le nom selon la nomenclature existante SamarinaPOS : type + abréviation de marque + YY-MM + référence modèle.
4. Regrouper les lignes d'un même modèle en famille de variantes Couleur × Taille quand les combinaisons sont identifiables.
5. Permettre de fusionner des composants sélectionnés (ex. haut + bas) en un seul ensemble ; le coût unitaire est la somme des composants et la quantité disponible est limitée par le composant le moins disponible.
6. Calculer le coût normalisé en EUR puis en DZD avec le taux EUR/DZD et les frais unitaires ou globaux.
7. Créer une réception liée au fournisseur puis appliquer la réception effective pour augmenter le stock et journaliser le mouvement.

Les prix de vente 1/2/3 restent à compléter par l'utilisateur. Une facture n'est pas considérée comme exacte tant que les références, quantités, coûts, correspondances et écarts ne sont pas vérifiés.

## Confidentialité, coûts et limites

Aucun compte AWS, Textract, Bedrock, bucket S3, clé API ou abonnement OCR n'est requis. Les modèles PaddleOCR sont intégrés à l'installateur ; les documents sont traités localement.

L'OCR imprimé fonctionne mieux sur des documents nets, droits et bien contrastés. L'écriture manuscrite, les scans flous, les tableaux complexes et les noms commerciaux inhabituels peuvent être mal reconnus. Aucune précision parfaite n'est garantie : les scores de confiance et la validation humaine restent nécessaires. Les taux de change non EUR doivent être confirmés avant réception.
